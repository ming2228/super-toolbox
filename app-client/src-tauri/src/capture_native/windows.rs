use super::{filename, parse, sorted, Callback, Frame, Shortcut};
use std::{
    ffi::OsString,
    mem::size_of,
    os::windows::ffi::OsStringExt,
    path::PathBuf,
    ptr::{null, null_mut},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::*,
        Graphics::{Dwm::*, Gdi::*},
        System::{DataExchange::*, Memory::*, Threading::GetCurrentThreadId},
        UI::{Controls::Dialogs::*, HiDpi::*, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
    },
};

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

pub fn capture(previous: Option<(i32, i32)>) -> Result<Frame, String> {
    let _dpi = Physical::enter();
    unsafe {
        let mut pt = POINT::default();
        if let Some((x, y)) = previous {
            pt = POINT { x, y };
        } else if GetCursorPos(&mut pt) == 0 {
            return Err("无法获取鼠标位置".into());
        }
        let display = MonitorFromPoint(pt, MONITOR_DEFAULTTONULL);
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if display.is_null() || GetMonitorInfoW(display, &mut info) == 0 {
            return Err("无法定位截图显示器".into());
        }
        let RECT {
            left: x,
            top: y,
            right,
            bottom,
        } = info.rcMonitor;
        if previous.is_some_and(|p| p != (x, y)) {
            return Err("显示器布局已变更，请重新截图".into());
        }
        let (width, height) = (right - x, bottom - y);
        let (mut dpi, mut vertical) = (96, 96);
        GetDpiForMonitor(display, MDT_EFFECTIVE_DPI, &mut dpi, &mut vertical);
        let screen = GetDC(null_mut());
        if screen.is_null() {
            return Err("无法访问桌面".into());
        }
        let dc = CreateCompatibleDC(screen);
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        let result = (|| {
            if dc.is_null() || bitmap.is_null() {
                return Err("无法创建截图位图".into());
            }
            let old = SelectObject(dc, bitmap);
            if old.is_null() {
                return Err("无法选择截图位图".into());
            }
            let copied = BitBlt(dc, 0, 0, width, height, screen, x, y, SRCCOPY | CAPTUREBLT);
            SelectObject(dc, old);
            if copied == 0 {
                return Err("无法读取桌面图像".into());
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
                return Err("截图数据不完整".into());
            }
            for pixel in rgba.chunks_exact_mut(4) {
                pixel.swap(0, 2);
                pixel[3] = 255;
            }
            Ok(Frame {
                x,
                y,
                width: width as u32,
                height: height as u32,
                scale: dpi as f64 / 96.,
                rgba,
            })
        })();
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        if !dc.is_null() {
            DeleteDC(dc);
        }
        ReleaseDC(null_mut(), screen);
        result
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

// Keep the controls interactive while the screen is being captured. Only the
// wheel target needs a hole for Windows to route real wheel events to Chromium.
pub fn scroll(overlay: isize, x: i32, y: i32) -> Result<(), String> {
    let _dpi = Physical::enter();
    let hwnd = overlay as HWND;
    unsafe {
        let mut before = POINT::default();
        let mut rect = RECT::default();
        if GetCursorPos(&mut before) == 0 || GetWindowRect(hwnd, &mut rect) == 0 {
            return Err("无法定位滚动区域".into());
        }
        let (u, v) = (x - rect.left, y - rect.top);
        let area = CreateRectRgn(0, 0, rect.right - rect.left, rect.bottom - rect.top);
        let hole = CreateRectRgn(u - 1, v - 1, u + 2, v + 2);
        let ready = !area.is_null()
            && !hole.is_null()
            && CombineRgn(area, area, hole, RGN_DIFF) != 0
            && SetWindowRgn(hwnd, area, 1) != 0;
        DeleteObject(hole);
        if !ready {
            DeleteObject(area);
            return Err("无法定位滚动窗口".into());
        }
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    mouseData: (-240i32) as u32,
                    dwFlags: MOUSEEVENTF_WHEEL,
                    ..Default::default()
                },
            },
        };
        let sent = SetCursorPos(x, y) != 0 && SendInput(1, &input, size_of::<INPUT>() as i32) == 1;
        thread::sleep(Duration::from_millis(30));
        SetWindowRgn(hwnd, null_mut(), 1);
        let mut after = POINT::default();
        if GetCursorPos(&mut after) != 0 && (after.x, after.y) == (x, y) {
            SetCursorPos(before.x, before.y);
        }
        if !sent {
            return Err("无法滚动目标窗口，请检查窗口权限".into());
        }
    }
    Ok(())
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
