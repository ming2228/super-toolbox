use super::{filename, parse, sorted, Callback, CaptureError, Frame, Shortcut};
use std::{
    ffi::OsString,
    mem::size_of,
    os::windows::ffi::OsStringExt,
    path::PathBuf,
    ptr::{null, null_mut},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;
use windows_sys::{
    core::w,
    Win32::{
        Foundation::*,
        Graphics::{Dwm::*, Gdi::*},
        System::{DataExchange::*, Memory::*, Threading::GetCurrentThreadId},
        UI::{
            Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK},
            Controls::Dialogs::*,
            HiDpi::*,
            Input::KeyboardAndMouse::*,
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass, ShellExecuteW},
            WindowsAndMessaging::*,
        },
    },
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct FocusTarget {
    hwnd: isize,
    pid: u32,
    thread: u32,
}

fn external_window(hwnd: HWND) -> Option<FocusTarget> {
    unsafe {
        let mut pid = 0;
        let thread = GetWindowThreadProcessId(hwnd, &mut pid);
        if thread == 0
            || pid == std::process::id()
            || IsWindowVisible(hwnd) == 0
            || IsIconic(hwnd) != 0
            || IsWindowEnabled(hwnd) == 0
        {
            return None;
        }
        Some(FocusTarget {
            hwnd: hwnd as isize,
            pid,
            thread,
        })
    }
}

pub(super) fn foreground() -> Option<FocusTarget> {
    external_window(unsafe { GetForegroundWindow() })
}

pub(super) struct FocusObserver(HWINEVENTHOOK);

impl FocusObserver {
    pub(super) fn start() -> Option<Self> {
        unsafe extern "system" fn changed(
            _: HWINEVENTHOOK,
            _: u32,
            hwnd: HWND,
            _: i32,
            _: i32,
            _: u32,
            _: u32,
        ) {
            if let Some(target) = external_window(hwnd) {
                super::focus::activated(target);
            }
        }
        let hook = unsafe {
            SetWinEventHook(
                EVENT_SYSTEM_FOREGROUND,
                EVENT_SYSTEM_FOREGROUND,
                null_mut(),
                Some(changed),
                0,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
            )
        };
        if hook.is_null() {
            eprintln!(
                "Cannot observe pinned window focus: {}",
                std::io::Error::last_os_error()
            );
            return None;
        }
        Some(Self(hook))
    }
}

impl Drop for FocusObserver {
    fn drop(&mut self) {
        unsafe {
            UnhookWinEvent(self.0);
        }
    }
}

pub(super) fn focus_window(
    window: &tauri::WebviewWindow<tauri::DynRuntime>,
) -> Result<isize, String> {
    window
        .hwnd()
        .map(|hwnd| hwnd.0 as isize)
        .map_err(|e| e.to_string())
}

pub(super) fn restore_focus(id: isize, previous: FocusTarget) {
    let target = previous.hwnd as HWND;
    // Recheck the handle's owner and respect switches to any other window,
    // including another pin or an active screenshot overlay.
    if external_window(target) == Some(previous) && unsafe { GetForegroundWindow() } as isize == id
    {
        unsafe {
            SetForegroundWindow(target);
        }
    }
}

// Worker threads may be reused by the runtime. Restore their previous DPI mode.
struct Physical(DPI_AWARENESS_CONTEXT);
impl Physical {
    fn enter() -> Self {
        unsafe {
            Self(SetThreadDpiAwarenessContext(
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            ))
        }
    }
}
impl Drop for Physical {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                SetThreadDpiAwarenessContext(self.0);
            }
        }
    }
}

fn monitor(previous: Option<(i32, i32)>) -> Result<([i32; 4], f64), CaptureError> {
    unsafe {
        let mut pt = POINT::default();
        if let Some((x, y)) = previous {
            pt = POINT { x, y };
        } else if GetCursorPos(&mut pt) == 0 {
            return Err(CaptureError::Desktop("无法获取鼠标位置"));
        }
        let display = MonitorFromPoint(pt, MONITOR_DEFAULTTONULL);
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if display.is_null() || GetMonitorInfoW(display, &mut info) == 0 {
            return Err(CaptureError::Display("无法定位截图显示器"));
        }
        let RECT {
            left: x,
            top: y,
            right,
            bottom,
        } = info.rcMonitor;
        if previous.is_some_and(|p| p != (x, y)) {
            return Err(CaptureError::Display("显示器布局已变更"));
        }
        let (width, height) = (right - x, bottom - y);
        let (mut dpi, mut vertical) = (96, 96);
        GetDpiForMonitor(display, MDT_EFFECTIVE_DPI, &mut dpi, &mut vertical);
        Ok(([x, y, width, height], dpi as f64 / 96.))
    }
}

// Keep the memory DC and its region-sized bitmap for the entire recording.
// GetDC/ReleaseDC for the desktop must always run on the same worker.
struct CaptureBitmap {
    dc: HDC,
    bitmap: HBITMAP,
    width: i32,
    height: i32,
}

// SAFETY: CreateCompatibleDC uses a non-null device. These GDI objects are
// process-local and never accessed concurrently (exclusive read or Drop).
unsafe impl Send for CaptureBitmap {}

impl CaptureBitmap {
    fn new(width: i32, height: i32) -> Result<Self, CaptureError> {
        unsafe {
            let screen = GetDC(null_mut());
            if screen.is_null() {
                return Err(CaptureError::Desktop("无法访问桌面"));
            }
            let dc = CreateCompatibleDC(screen);
            let bitmap = CreateCompatibleBitmap(screen, width, height);
            ReleaseDC(null_mut(), screen);
            let buffer = Self {
                dc,
                bitmap,
                width,
                height,
            };
            if dc.is_null() || bitmap.is_null() {
                return Err(CaptureError::Desktop("无法创建截图位图"));
            }
            Ok(buffer)
        }
    }

    fn read(&mut self, x: i32, y: i32) -> Result<Vec<u8>, CaptureError> {
        let Self {
            dc,
            bitmap,
            width,
            height,
        } = *self;
        unsafe {
            let old = SelectObject(dc, bitmap);
            if old.is_null() {
                return Err(CaptureError::Desktop("无法选择截图位图"));
            }
            let screen = GetDC(null_mut());
            if screen.is_null() {
                SelectObject(dc, old);
                return Err(CaptureError::Desktop("无法访问桌面"));
            }
            let copied = BitBlt(dc, 0, 0, width, height, screen, x, y, SRCCOPY | CAPTUREBLT);
            ReleaseDC(null_mut(), screen);
            SelectObject(dc, old);
            if copied == 0 {
                return Err(CaptureError::Desktop("无法读取桌面图像"));
            }
            let mut rgba = vec![0u8; width as usize * height as usize * 4];
            let mut format = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    ..Default::default()
                },
                ..Default::default()
            };
            if GetDIBits(
                dc,
                bitmap,
                0,
                height as u32,
                rgba.as_mut_ptr().cast(),
                &mut format,
                DIB_RGB_COLORS,
            ) != height
            {
                return Err(CaptureError::Desktop("截图数据不完整"));
            }
            for pixel in rgba.chunks_exact_mut(4) {
                pixel.swap(0, 2);
                pixel[3] = 255;
            }
            Ok(rgba)
        }
    }
}

impl Drop for CaptureBitmap {
    fn drop(&mut self) {
        unsafe {
            if !self.dc.is_null() {
                DeleteDC(self.dc);
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
        }
    }
}

pub fn capture(previous: Option<(i32, i32)>) -> Result<Frame, CaptureError> {
    let _dpi = Physical::enter();
    let ([x, y, width, height], scale) = monitor(previous)?;
    Ok(Frame {
        x,
        y,
        width: width as u32,
        height: height as u32,
        scale,
        rgba: CaptureBitmap::new(width, height)?.read(x, y)?,
    })
}

pub struct LiveCapture {
    overlay: isize,
    previous_affinity: u32,
    display: ([i32; 4], f64),
    area: RECT,
    wheel_target: Mutex<Option<(WheelTarget, Instant)>>,
    frame: Mutex<(CaptureBitmap, Instant)>,
    desktop: Mutex<Option<CaptureBitmap>>,
}

fn selection(
    [left, top, width, height]: [i32; 4],
    [x, y, w, h]: [u32; 4],
) -> Result<RECT, CaptureError> {
    if w == 0
        || h == 0
        || i64::from(x) + i64::from(w) > i64::from(width)
        || i64::from(y) + i64::from(h) > i64::from(height)
    {
        return Err(CaptureError::Display("滚动选区超出显示器范围"));
    }
    Ok(RECT {
        left: left + x as i32,
        top: top + y as i32,
        right: left + (x + w) as i32,
        bottom: top + (y + h) as i32,
    })
}

impl LiveCapture {
    pub fn start(
        window: &tauri::WebviewWindow<tauri::DynRuntime>,
        origin: (i32, i32),
        scale: f64,
        region: [u32; 4],
    ) -> Result<Self, CaptureError> {
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        let _dpi = Physical::enter();
        let display = monitor(Some(origin))?;
        if display.1 != scale {
            return Err(CaptureError::Display("显示器缩放已变更"));
        }
        let area = selection(display.0, region)?;
        let bitmap = CaptureBitmap::new(area.right - area.left, area.bottom - area.top)?;
        // Apply protection synchronously before reading the first frame. The
        // regular overlay is unprotected if its affinity cannot be queried.
        let mut previous_affinity = WDA_NONE;
        unsafe {
            GetWindowDisplayAffinity(hwnd, &mut previous_affinity);
            if SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) == 0 {
                return Err(CaptureError::Desktop("无法从录制画面中排除截图窗口"));
            }
            DwmFlush();
        }
        Ok(Self {
            overlay: hwnd as isize,
            previous_affinity,
            display,
            area,
            wheel_target: Mutex::new(None),
            frame: Mutex::new((bitmap, Instant::now())),
            desktop: Mutex::new(None),
        })
    }

    pub fn next(&self) -> Result<Option<Vec<u8>>, CaptureError> {
        let mut frame = self.frame.lock().unwrap();
        let (bitmap, deadline) = &mut *frame;
        if let Some(wait) = deadline.checked_duration_since(Instant::now()) {
            thread::sleep(wait);
        }
        *deadline = Instant::now() + Duration::from_micros(33_333);
        let _dpi = Physical::enter();
        self.check_display()?;
        bitmap.read(self.area.left, self.area.top).map(Some)
    }

    fn check_display(&self) -> Result<(), CaptureError> {
        let ([x, y, ..], _) = self.display;
        if monitor(Some((x, y)))? != self.display {
            return Err(CaptureError::Display("显示器尺寸或缩放已变更"));
        }
        Ok(())
    }

    // The overlay stays excluded throughout the session. Keep the full-screen
    // bitmap separate so preview reads never hold the selection's frame lock.
    pub fn background(&self) -> Result<Vec<u8>, CaptureError> {
        let _dpi = Physical::enter();
        self.check_display()?;
        let ([x, y, width, height], _) = self.display;
        let mut desktop = self.desktop.lock().unwrap();
        let bitmap = match desktop.as_mut() {
            Some(bitmap) => bitmap,
            None => desktop.insert(CaptureBitmap::new(width, height)?),
        };
        bitmap.read(x, y)
    }

    pub fn wheel(&self, x: i32, y: i32, pixels: i32) -> Result<(), CaptureError> {
        directed_wheel(
            self.overlay,
            Some(&self.area),
            POINT { x, y },
            pixels,
            &mut self.wheel_target.lock().unwrap(),
        )
    }
}

impl Drop for LiveCapture {
    fn drop(&mut self) {
        unsafe {
            SetWindowDisplayAffinity(self.overlay as HWND, self.previous_affinity);
        }
    }
}

// Preserve high-resolution wheel deltas. A full notch (120 units) is
// approximately 120 logical pixels in browsers, depending on user settings.
fn wheel_params(pt: POINT, pixels: i32) -> Result<(WPARAM, LPARAM), CaptureError> {
    let (Ok(x), Ok(y)) = (i16::try_from(pt.x), i16::try_from(pt.y)) else {
        return Err(CaptureError::Display("滚动位置超出 Windows 滚轮坐标范围"));
    };
    let delta = pixels
        .saturating_neg()
        .clamp(i16::MIN as i32, i16::MAX as i32);
    Ok((
        (delta as u16 as usize) << 16,
        ((y as u16 as isize) << 16) | x as u16 as isize,
    ))
}

pub fn show_failure(error: &CaptureError, allow_retry: bool) -> bool {
    let title = if allow_retry {
        "截图失败"
    } else {
        "滚动截图已暂停"
    };
    let title: Vec<u16> = format!("{} · {title}", crate::APP_NAME)
        .encode_utf16()
        .chain([0])
        .collect();
    let dialog = |message: &str, buttons| {
        let message = message.replace("Super Toolbox", crate::APP_NAME);
        let text: Vec<u16> = message.encode_utf16().chain([0]).collect();
        unsafe {
            MessageBoxW(
                null_mut(),
                text.as_ptr(),
                title.as_ptr(),
                buttons | MB_ICONWARNING | MB_SETFOREGROUND,
            )
        }
    };
    let mut message = error.message().to_owned();
    if !allow_retry {
        message.push_str("\n已保留当前画面。");
    }
    if matches!(error, CaptureError::Display(_)) {
        if !allow_retry {
            message.push_str("请先保存需要的内容，按 Esc 退出当前截图后再重新截图。");
        }
        message.push_str("\n\n请检查显示器连接和排列，将鼠标移到目标屏幕后重新截图。\n\n点击“确定”打开 Windows 显示设置。");
        if dialog(&message, MB_OKCANCEL) == IDOK {
            let result = unsafe {
                ShellExecuteW(
                    null_mut(),
                    w!("open"),
                    w!("ms-settings:display"),
                    null(),
                    null(),
                    SW_SHOWNORMAL,
                )
            };
            if result as isize <= 32 {
                dialog(
                    "无法打开显示设置。请手动前往 Windows 设置 → 系统 → 显示。",
                    MB_OK,
                );
            }
        }
        return false;
    }
    if matches!(error, CaptureError::Desktop(_)) {
        message
            .push_str("\n\n请返回普通桌面，等待系统确认窗口关闭。如果使用远程桌面，请检查连接。");
    }
    if allow_retry {
        message.push_str("\n\n点击“重试”重新截图。若仍失败，请重启 Super Toolbox。");
        dialog(&message, MB_RETRYCANCEL) == IDRETRY
    } else {
        message.push_str("\n\n请确认目标窗口仍在选区内，再手动重试滚动截图。");
        dialog(&message, MB_OK);
        false
    }
}

struct HitTest {
    overlay: HWND,
    point: POINT,
    targets: Vec<[i32; 4]>,
}

unsafe extern "system" fn hit(hwnd: HWND, data: LPARAM) -> i32 {
    let test = &mut *(data as *mut HitTest);
    if hwnd == test.overlay || IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
        return 1;
    }
    let mut cloaked = 0u32;
    DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED as u32,
        (&mut cloaked as *mut u32).cast(),
        4,
    );
    if cloaked != 0 {
        return 1;
    }
    let mut rect = RECT::default();
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS as u32,
        (&mut rect as *mut RECT).cast(),
        size_of::<RECT>() as u32,
    ) < 0
        && GetWindowRect(hwnd, &mut rect) == 0
    {
        return 1;
    }
    if PtInRect(&rect, test.point) == 0 {
        return 1;
    }
    // Walk the first window's native controls, avoiding click-through children.
    let mut current = hwnd;
    for _ in 0..32 {
        test.targets.push([
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
        ]);
        let mut local = test.point;
        if ScreenToClient(current, &mut local) == 0 {
            break;
        }
        let child = ChildWindowFromPointEx(current, local, CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT);
        if child.is_null()
            || child == current
            || GetWindowRect(child, &mut rect) == 0
            || PtInRect(&rect, test.point) == 0
        {
            break;
        }
        current = child;
    }
    0
}

fn find(overlay: isize, x: i32, y: i32) -> HitTest {
    let _dpi = Physical::enter();
    let mut test = HitTest {
        overlay: overlay as HWND,
        point: POINT { x, y },
        targets: vec![],
    };
    unsafe {
        EnumWindows(Some(hit), &mut test as *mut _ as LPARAM);
    }
    test
}

pub fn elements(overlay: isize, x: i32, y: i32) -> Vec<[i32; 4]> {
    sorted(find(overlay, x, y).targets)
}

// The real pointer must stay over the overlay so physical wheel input still
// reaches the capture UI. Keep both the probe and its opening in the selection.
fn wheel_probe(area: &RECT, point: POINT, cursor: POINT, radius: i32) -> Option<(POINT, RECT)> {
    let d = radius + 1;
    // If the pointer sits on the last column of the intended window, a
    // second probe farther to the right would still hit its neighbour.
    let offset = if radius == 0 { d } else { -d };
    let (x, y) = [
        (point.x, point.y),
        (cursor.x + offset, point.y),
        (cursor.x - offset, point.y),
        (point.x, cursor.y + offset),
        (point.x, cursor.y - offset),
    ]
    .into_iter()
    .filter(|&(x, y)| {
        (area.left..area.right).contains(&x)
            && (area.top..area.bottom).contains(&y)
            && x.abs_diff(cursor.x).max(y.abs_diff(cursor.y)) > radius as u32
    })
    .min_by_key(|&(x, y)| x.abs_diff(point.x).max(y.abs_diff(point.y)))?;
    let hole = RECT {
        left: (x - radius).max(area.left),
        top: (y - radius).max(area.top),
        right: (x + d).min(area.right),
        bottom: (y + d).min(area.bottom),
    };
    Some((POINT { x, y }, hole))
}

struct WheelHole(HWND, HRGN);

impl WheelHole {
    unsafe fn open(hwnd: HWND, rect: &RECT, hole: RECT) -> Result<Self, CaptureError> {
        let mut previous = CreateRectRgn(0, 0, 0, 0);
        if previous.is_null() {
            return Err("无法创建截图窗口区域".into());
        }
        if GetWindowRgn(hwnd, previous) == RGN_ERROR {
            DeleteObject(previous);
            previous = null_mut();
        }
        let area = CreateRectRgn(0, 0, rect.right - rect.left, rect.bottom - rect.top);
        let base = if previous.is_null() { area } else { previous };
        let hole = CreateRectRgn(
            hole.left - rect.left,
            hole.top - rect.top,
            hole.right - rect.left,
            hole.bottom - rect.top,
        );
        let ready = !area.is_null()
            && !hole.is_null()
            && CombineRgn(area, base, hole, RGN_DIFF) > NULLREGION
            && SetWindowRgn(hwnd, area, 0) != 0;
        DeleteObject(hole);
        if !ready {
            DeleteObject(area);
            if !previous.is_null() {
                DeleteObject(previous);
            }
            return Err("无法为滚动操作设置截图窗口区域".into());
        }
        Ok(Self(hwnd, previous))
    }
}

impl Drop for WheelHole {
    fn drop(&mut self) {
        unsafe {
            // On success Windows takes ownership of the restored region.
            if SetWindowRgn(self.0, self.1, 0) == 0 && !self.1.is_null() {
                DeleteObject(self.1);
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct WheelTarget {
    root: isize,
    pid: u32,
}

impl WheelTarget {
    unsafe fn at(overlay: HWND, point: POINT, requested: POINT) -> Option<(Self, HWND)> {
        let target = WindowFromPoint(point);
        if target.is_null() {
            return None;
        }
        let root = GetAncestor(target, GA_ROOT);
        // A CEF child can be returned instead of the overlay itself. Never
        // route that wheel back into the webview that requested it.
        let mut pid = 0;
        let mut bounds = RECT::default();
        if root.is_null()
            || root == overlay
            || root == GetDesktopWindow()
            || root == GetShellWindow()
            || GetWindowThreadProcessId(root, &mut pid) == 0
            || GetWindowRect(root, &mut bounds) == 0
            || PtInRect(&bounds, requested) == 0
        {
            return None;
        }
        Some((
            Self {
                root: root as isize,
                pid,
            },
            target,
        ))
    }
}

// Only acquisition is retryable. A timed-out SendMessageTimeoutW may still
// have reached the recipient, so a single step can dispatch at most once.
fn route_wheel<T>(
    previous: &mut Option<(WheelTarget, Instant)>,
    mut locate: impl FnMut(i32) -> Result<(WheelTarget, T), CaptureError>,
    send: impl FnOnce(T) -> Result<(), CaptureError>,
) -> Result<(), CaptureError> {
    let active = previous.filter(|(_, at)| at.elapsed() < Duration::from_millis(150));
    let (target, delivery) = locate(0).or_else(|_| locate(1))?;
    if active.is_some_and(|(old, _)| old != target) {
        return Err("滚动窗口已切换，已停止采集".into());
    }
    send(delivery)?;
    *previous = Some((target, Instant::now()));
    Ok(())
}

pub fn scroll(overlay: isize, x: i32, y: i32, pixels: i32) -> Result<(), CaptureError> {
    directed_wheel(overlay, None, POINT { x, y }, pixels, &mut None)
}

fn directed_wheel(
    overlay: isize,
    selection: Option<&RECT>,
    requested: POINT,
    pixels: i32,
    previous: &mut Option<(WheelTarget, Instant)>,
) -> Result<(), CaptureError> {
    if pixels == 0 {
        return Ok(());
    }
    let _dpi = Physical::enter();
    let hwnd = overlay as HWND;
    unsafe {
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return Err("无法定位滚动区域".into());
        }
        let area = selection.unwrap_or(&rect);
        if PtInRect(area, requested) == 0 || PtInRect(&rect, requested) == 0 {
            return Err("无法定位滚动区域".into());
        }
        route_wheel(
            previous,
            |radius| {
                let mut cursor = POINT::default();
                if GetCursorPos(&mut cursor) == 0 {
                    return Err("无法获取鼠标位置".into());
                }
                let (pt, opening) =
                    wheel_probe(area, requested, cursor, radius).ok_or("无法定位滚动区域")?;
                let hole = WheelHole::open(hwnd, &rect, opening)?;
                // Retry with a small margin if the one-pixel opening missed.
                // Wait for composition only on this slow path.
                if radius > 0 {
                    DwmFlush();
                }
                let (identity, target) =
                    WheelTarget::at(hwnd, pt, requested).ok_or("选区下方没有可接收滚轮的窗口")?;
                Ok((identity, (hole, target, pt)))
            },
            |(_hole, target, pt)| {
                // Chromium checks WindowFromPoint again during delivery.
                let (wparam, lparam) = wheel_params(pt, pixels)?;
                if SendMessageTimeoutW(
                    target,
                    WM_MOUSEWHEEL,
                    wparam,
                    lparam,
                    SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
                    200,
                    null_mut(),
                ) == 0
                {
                    return Err(
                        "无法发送滚轮操作。请确认目标窗口响应正常，且与 Super Toolbox 的权限级别一致"
                            .into(),
                    );
                }
                Ok(())
            },
        )
    }
}

// CEF can activate the frameless overlay before the shortcut's Alt key is
// released. There is no menu bar to activate. Keep Alt+Space and other
// system commands (and the main application window) untouched.
fn opens_menu_bar(message: u32, w: WPARAM, l: LPARAM) -> bool {
    message == WM_SYSCOMMAND && w & 0xfff0 == SC_KEYMENU as usize && l == 0
}

unsafe extern "system" fn overlay_messages(
    hwnd: HWND,
    message: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    if opens_menu_bar(message, w, l) {
        return 0;
    }
    if message == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(overlay_messages), id);
    }
    DefSubclassProc(hwnd, message, w, l)
}

fn set_dwm_flag(hwnd: HWND, attribute: DWMWINDOWATTRIBUTE, enabled: bool) -> bool {
    let value = i32::from(enabled);
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            attribute as u32,
            (&value as *const i32).cast(),
            size_of::<i32>() as u32,
        ) >= 0
    }
}

// Make CEF render into a real surface while DWM keeps it off screen. A
// completely hidden webview can suspend requestAnimationFrame until show().
pub fn stage_overlay(
    window: &tauri::WebviewWindow<tauri::DynRuntime>,
    menu_watch: &mpsc::Sender<()>,
) -> Result<bool, String> {
    let id = focus_window(window)?;
    let (installed, staged) = window
        .run_on_main_thread_blocking(move || unsafe {
            let installed = SetWindowSubclass(id as HWND, Some(overlay_messages), 1, 0) != 0;
            set_dwm_flag(id as HWND, DWMWA_TRANSITIONS_FORCEDISABLED, true);
            (installed, set_dwm_flag(id as HWND, DWMWA_CLOAK, true))
        })
        .map_err(|e| e.to_string())?;
    if installed {
        let _ = menu_watch.send(());
    } else {
        // Let the watchdog cover the rest of startup until the sender drops.
        eprintln!("Cannot install screenshot menu handler");
    }
    if staged {
        window.show().map_err(|e| e.to_string())?;
    }
    Ok(staged)
}

pub fn reveal_overlay(
    window: &tauri::WebviewWindow<tauri::DynRuntime>,
    staged: bool,
) -> tauri::Result<()> {
    if !staged {
        // Keep the original hidden-until-ready path on unsupported desktops.
        return window.show();
    }
    let hwnd = window.hwnd()?.0 as HWND;
    unsafe { DwmFlush() };
    if !set_dwm_flag(hwnd, DWMWA_CLOAK, false) {
        return Err(std::io::Error::other("无法显示截图窗口").into());
    }
    Ok(())
}

fn dismiss_menu(system_only: bool) {
    unsafe {
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if GetGUIThreadInfo(0, &mut info) != 0
            && !info.hwndMenuOwner.is_null()
            && (!system_only || info.flags & GUI_SYSTEMMENUMODE != 0)
        {
            let mut pid = 0;
            GetWindowThreadProcessId(info.hwndMenuOwner, &mut pid);
            if pid == std::process::id() {
                PostMessageW(info.hwndMenuOwner, WM_CANCELMODE, 0, 0);
            }
        }
    }
}

// Snapshot an open tray menu before cancelling it.
pub fn dismiss_after_frame() {
    dismiss_menu(false);
}

// Alt can be released *after* the snapshot, starting a system menu on the
// hidden CEF window. Its nested loop blocks the UI thread, including build()
// itself, so guard the gap until the window subclass is in place.
pub fn watch_capture_menu() -> mpsc::Sender<()> {
    let (done, wait) = mpsc::channel();
    let _ = thread::Builder::new()
        .name("capture-menu".into())
        .spawn(move || {
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(5)
                && wait.recv_timeout(Duration::from_millis(16))
                    == Err(mpsc::RecvTimeoutError::Timeout)
            {
                dismiss_menu(true);
            }
        });
    done
}

// RegisterHotKey belongs to the thread that owns its message queue. Register a
// replacement before retiring the current thread so conflicts preserve its key.
struct Listener {
    shortcut: Shortcut,
    callback: Arc<Mutex<Callback>>,
    id: u32,
    worker: thread::JoinHandle<()>,
}

impl Listener {
    fn start(shortcut: Shortcut, callback: Callback) -> Result<Self, String> {
        let (tx, rx) = mpsc::channel();
        let callback = Arc::new(Mutex::new(callback));
        let handler = callback.clone();
        let worker = thread::Builder::new()
            .name("screenshot-hotkey".into())
            .spawn(move || unsafe {
                let mut mods = MOD_NOREPEAT;
                if shortcut.ctrl {
                    mods |= MOD_CONTROL;
                }
                if shortcut.alt {
                    mods |= MOD_ALT;
                }
                if shortcut.meta {
                    mods |= MOD_WIN;
                }
                if shortcut.shift {
                    mods |= MOD_SHIFT;
                }
                let key = if shortcut.key <= 12 {
                    VK_F1 as u32 + shortcut.key as u32 - 1
                } else {
                    shortcut.key as u32
                };
                let mut message = MSG::default();
                PeekMessageW(&mut message, null_mut(), 0, 0, PM_NOREMOVE);
                if RegisterHotKey(null_mut(), 1, mods, key) == 0 {
                    let _ = tx.send(Err(format!(
                        "截图快捷键被占用或由系统保留（{}）",
                        std::io::Error::last_os_error()
                    )));
                    return;
                }
                if tx.send(Ok(GetCurrentThreadId())).is_ok() {
                    while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
                        if message.message == WM_HOTKEY {
                            let callback = handler.lock().unwrap().clone();
                            let _ = thread::Builder::new().spawn(move || callback());
                        }
                    }
                }
                UnregisterHotKey(null_mut(), 1);
            })
            .map_err(|e| e.to_string())?;
        let id = rx.recv().map_err(|e| e.to_string())??;
        Ok(Self {
            shortcut,
            callback,
            id,
            worker,
        })
    }
}

pub fn register(shortcut: Option<&str>, callback: Callback) -> Result<(), String> {
    static ACTIVE: Mutex<Option<Listener>> = Mutex::new(None);
    let mut active = ACTIVE.lock().unwrap();
    let next = shortcut.map(parse).transpose()?;
    if let Some(old) = active.as_ref() {
        if Some(old.shortcut) == next {
            *old.callback.lock().unwrap() = callback;
            return Ok(());
        }
    }
    let new = next.map(|s| Listener::start(s, callback)).transpose()?;
    if let Some(old) = std::mem::replace(&mut *active, new) {
        if unsafe { PostThreadMessageW(old.id, WM_QUIT, 0, 0) } != 0 {
            let _ = old.worker.join();
        }
    }
    Ok(())
}

unsafe fn publish(format: u32, bytes: &[u8]) -> bool {
    let memory = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
    if memory.is_null() {
        return false;
    }
    let data = GlobalLock(memory);
    if !data.is_null() {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), data.cast(), bytes.len());
        GlobalUnlock(memory);
        if !SetClipboardData(format, memory).is_null() {
            return true;
        }
    }
    GlobalFree(memory);
    false
}

fn dib(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let image = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .map_err(|e| e.to_string())?
        .into_rgba8();
    let mut out = vec![0; 40];
    out[0..4].copy_from_slice(&40u32.to_le_bytes());
    out[4..8].copy_from_slice(&image.width().to_le_bytes());
    out[8..12].copy_from_slice(&image.height().to_le_bytes());
    out[12] = 1;
    out[14] = 32;
    out.reserve(image.len());
    for row in image.rows().rev() {
        for p in row {
            out.extend_from_slice(&[p[2], p[1], p[0], p[3]]);
        }
    }
    Ok(out)
}

pub fn copy_png(bytes: &[u8]) -> Result<(), String> {
    let bitmap = dib(bytes)?;
    unsafe {
        // A non-null clipboard owner is required after EmptyClipboard.
        let owner = CreateWindowExW(
            0,
            w!("STATIC"),
            null(),
            0,
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            null_mut(),
            null_mut(),
            null(),
        );
        if owner.is_null() {
            return Err("无法创建剪贴板窗口".into());
        }
        let mut copied = false;
        for _ in 0..10 {
            if OpenClipboard(owner) != 0 {
                if EmptyClipboard() != 0 {
                    let png = RegisterClipboardFormatW(w!("PNG"));
                    copied = png != 0 && publish(png, bytes);
                    // CF_DIB for applications which do not consume registered PNG.
                    copied |= publish(8, &bitmap);
                }
                CloseClipboard();
                break;
            }
            thread::sleep(Duration::from_millis(12));
        }
        DestroyWindow(owner);
        if copied {
            Ok(())
        } else {
            Err("无法写入系统剪贴板，请稍后重试".into())
        }
    }
}

pub fn save_dialog(format: &str) -> Result<Option<PathBuf>, String> {
    let mut path = vec![0u16; 32768];
    for (dst, ch) in path.iter_mut().zip(filename(format).encode_utf16()) {
        *dst = ch;
    }
    let (filter, ext) = if format == "png" {
        (w!("PNG (*.png)\0*.png\0"), w!("png"))
    } else {
        (w!("JPEG (*.jpg;*.jpeg)\0*.jpg;*.jpeg\0"), w!("jpg"))
    };
    let mut dialog = OPENFILENAMEW {
        lStructSize: size_of::<OPENFILENAMEW>() as u32,
        lpstrFile: path.as_mut_ptr(),
        nMaxFile: path.len() as u32,
        lpstrFilter: filter,
        lpstrDefExt: ext,
        nFilterIndex: 1,
        Flags: OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER,
        ..Default::default()
    };
    unsafe {
        if GetSaveFileNameW(&mut dialog) == 0 {
            let error = CommDlgExtendedError();
            return if error == 0 {
                Ok(None)
            } else {
                Err(format!("保存对话框错误 {error}"))
            };
        }
    }
    let len = path.iter().position(|x| *x == 0).unwrap_or(path.len());
    Ok(Some(OsString::from_wide(&path[..len]).into()))
}

#[cfg(test)]
mod tests {
    use super::{route_wheel, selection, wheel_params, wheel_probe, WheelTarget, POINT, RECT};
    use std::time::{Duration, Instant};

    #[test]
    fn overlay_ignores_bare_alt_menu_activation_only() {
        use super::{opens_menu_bar, SC_CLOSE, SC_KEYMENU, WM_KEYUP, WM_SYSCOMMAND};
        let menu = SC_KEYMENU as usize;
        assert!(opens_menu_bar(WM_SYSCOMMAND, menu, 0));
        assert!(opens_menu_bar(WM_SYSCOMMAND, menu | 2, 0));
        assert!(!opens_menu_bar(WM_SYSCOMMAND, menu, 32));
        assert!(!opens_menu_bar(WM_SYSCOMMAND, SC_CLOSE as usize, 0));
        assert!(!opens_menu_bar(WM_KEYUP, menu, 0));
    }

    #[test]
    fn selection_accepts_secondary_display_edges_and_rejects_overflow() {
        let screen = [-1600, -120, 1600, 900];
        let r = selection(screen, [16, 40, 1584, 860]).unwrap();
        assert_eq!((r.left, r.top, r.right, r.bottom), (-1584, -80, 0, 780));
        assert!(selection(screen, [16, 40, 1585, 860]).is_err());
        assert!(selection(screen, [0, 0, 0, 860]).is_err());
        assert!(selection(screen, [0, u32::MAX, 80, 40]).is_err());
    }

    #[test]
    fn wheel_preserves_small_deltas_and_signed_screen_positions() {
        let point = POINT { x: -1275, y: -82 };
        for delta in [1, 4, 6, 12, -6, 240, -240] {
            let (w, l) = wheel_params(point, delta).unwrap();
            assert_eq!((w >> 16) as i16 as i32, -delta);
            assert_eq!(w & 0xffff, 0);
            assert_eq!(l as i16 as i32, point.x);
            assert_eq!((l >> 16) as i16 as i32, point.y);
        }
        assert!(wheel_params(POINT { x: 32768, y: 0 }, 4).is_err());
    }

    #[test]
    fn wheel_opening_stays_inside_selection_and_avoids_the_pointer() {
        let area = RECT {
            left: -1600,
            top: -16,
            right: -1592,
            bottom: 0,
        };
        for radius in [0, 1] {
            for x in area.left..area.right {
                for y in area.top..area.bottom {
                    let point = POINT { x, y };
                    for cursor in [point, POINT { x: x + 1, y }, POINT { x: 50, y: 40 }] {
                        let (pt, hole) = wheel_probe(&area, point, cursor, radius).unwrap();
                        assert!(hole.left >= area.left && hole.right <= area.right);
                        assert!(hole.top >= area.top && hole.bottom <= area.bottom);
                        let inside = |p: POINT| {
                            (hole.left..hole.right).contains(&p.x)
                                && (hole.top..hole.bottom).contains(&p.y)
                        };
                        assert!(inside(pt) && !inside(cursor));
                        assert!(pt.x.abs_diff(x).max(pt.y.abs_diff(y)) <= 2);
                        if cursor.x == 50 {
                            assert_eq!((pt.x, pt.y), (x, y));
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn wheel_retry_tries_the_other_side_of_a_window_boundary() {
        let area = RECT {
            left: 0,
            top: 0,
            right: 80,
            bottom: 40,
        };
        let point = POINT { x: 39, y: 20 };
        let (first, _) = wheel_probe(&area, point, point, 0).unwrap();
        let (second, hole) = wheel_probe(&area, point, point, 1).unwrap();
        assert_eq!(first.x, 40);
        assert!(second.x < point.x && hole.right <= point.x);
    }

    #[test]
    fn transient_overlay_hit_retries_before_sending_but_never_replays_a_timeout() {
        let target = WheelTarget { root: 1, pid: 2 };
        let mut probes = vec![];
        let mut sent = vec![];
        let result = route_wheel(
            &mut None,
            |radius| {
                probes.push(radius);
                if radius == 0 {
                    Err("overlay".into())
                } else {
                    Ok((target, 42))
                }
            },
            |child| {
                sent.push(child);
                Err("timeout".into())
            },
        );
        assert_eq!(result.unwrap_err().message(), "timeout");
        assert_eq!(probes, [0, 1]);
        assert_eq!(sent, [42]);
    }

    #[test]
    fn wheel_never_sends_on_a_persistent_miss_or_changed_root_or_process() {
        let target = WheelTarget { root: 1, pid: 2 };
        let mut probes = 0;
        let missed = route_wheel(
            &mut None,
            |_| {
                probes += 1;
                Err("miss".into())
            },
            |_: ()| panic!("no target"),
        );
        assert!(missed.is_err());
        assert_eq!(probes, 2);
        for next in [
            WheelTarget { root: 9, ..target },
            WheelTarget { pid: 3, ..target },
        ] {
            let mut last = Some((target, Instant::now()));
            let result = route_wheel(&mut last, |_| Ok((next, ())), |_| panic!("window changed"));
            assert!(result.is_err());
            last = Some((target, Instant::now() - Duration::from_secs(1)));
            route_wheel(&mut last, |_| Ok((next, ())), |_| Ok(())).unwrap();
            assert!(last.is_some_and(|(actual, _)| actual == next));
        }
    }

    #[test]
    fn dib_clipboard_uses_bottom_up_bgra() {
        use image::ImageEncoder;
        let mut png = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png)
            .write_image(
                &[1, 2, 3, 255, 4, 5, 6, 255],
                1,
                2,
                image::ExtendedColorType::Rgba8,
            )
            .unwrap();
        let dib = super::dib(&png).unwrap();
        assert_eq!(&dib[4..12], &[1, 0, 0, 0, 2, 0, 0, 0]);
        assert_eq!(&dib[40..], &[6, 5, 4, 255, 3, 2, 1, 255]);
        assert!(super::dib(b"invalid").is_err());
    }
}
