#[path = "menu.rs"]
mod menu;
use super::{filename, parse, sorted, Callback, CaptureError, Frame, Shortcut};
pub use menu::dismiss_after_frame;
use objc2::{class, msg_send, runtime::AnyObject};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationOptions, NSRunningApplication, NSWorkspace,
};
use objc2_foundation::NSString;
use std::{ffi::c_void, path::PathBuf, ptr::null_mut, sync::Mutex, thread, time::Duration};

type Ref = *mut c_void;
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Point {
    x: f64,
    y: f64,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Rect {
    origin: Point,
    width: f64,
    height: f64,
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(object: Ref);
    fn CFArrayGetCount(array: Ref) -> isize;
    fn CFArrayGetValueAtIndex(array: Ref, index: isize) -> Ref;
    fn CFDictionaryGetValue(dict: Ref, key: Ref) -> Ref;
    fn CFNumberGetValue(number: Ref, kind: isize, value: Ref) -> bool;
    fn CFStringCreateWithCString(
        allocator: Ref,
        text: *const std::ffi::c_char,
        encoding: u32,
    ) -> Ref;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGEventCreate(source: Ref) -> Ref;
    fn CGEventGetLocation(event: Ref) -> Point;
    fn CGGetDisplaysWithPoint(pt: Point, max: u32, list: *mut u32, count: *mut u32) -> i32;
    fn CGDisplayBounds(display: u32) -> Rect;
    fn CGDisplayCreateImage(display: u32) -> Ref;
    fn CGImageGetWidth(image: Ref) -> usize;
    fn CGImageGetHeight(image: Ref) -> usize;
    fn CGColorSpaceCreateDeviceRGB() -> Ref;
    fn CGBitmapContextCreate(
        bytes: Ref,
        w: usize,
        h: usize,
        bits: usize,
        stride: usize,
        color: Ref,
        info: u32,
    ) -> Ref;
    fn CGContextDrawImage(ctx: Ref, rect: Rect, image: Ref);
    fn CGPreflightPostEventAccess() -> bool;
    fn STSetCaptureWindow(handle: Ref, capturing: i32);
    fn STMenuBarHeight(x: i32, y: i32, width: f64) -> f64;
    fn STWheelWindow(overlay: u32, x: i32, y: i32) -> i32;
    fn STPostWheel(pid: i32, number: i32, x: f64, y: f64, height: f64, pixels: i32) -> i32;
    static kCGWindowNumber: Ref;
    fn CGWindowListCopyWindowInfo(options: u32, relative: u32) -> Ref;
    fn CGRectMakeWithDictionaryRepresentation(dict: Ref, rect: *mut Rect) -> bool;
    static kCGWindowBounds: Ref;
    static kCGWindowOwnerPID: Ref;
    static kCGWindowLayer: Ref;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXUIElementCreateApplication(pid: i32) -> Ref;
    fn AXUIElementSetMessagingTimeout(element: Ref, seconds: f32) -> i32;
    fn AXUIElementCopyElementAtPosition(element: Ref, x: f32, y: f32, result: *mut Ref) -> i32;
    fn AXUIElementCopyAttributeValue(element: Ref, attribute: Ref, result: *mut Ref) -> i32;
    fn AXValueGetValue(value: Ref, kind: u32, result: Ref) -> bool;
}

// Only use this for objects returned by Create/Copy, never for borrowed values.
struct Owned(Ref);
impl Owned {
    fn new(ptr: Ref) -> Option<Self> {
        (!ptr.is_null()).then_some(Self(ptr))
    }
}
impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0) }
        }
    }
}

// Retain the application instance so a reused PID cannot receive focus.
pub(super) type FocusTarget = objc2::rc::Retained<NSRunningApplication>;

pub(super) fn foreground() -> Option<FocusTarget> {
    on_main(|| {
        NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .filter(|app| *app != NSRunningApplication::currentApplication())
    })
}

pub(super) struct FocusObserver(
    objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2::runtime::NSObjectProtocol>>,
);

impl FocusObserver {
    pub(super) fn start() -> Option<Self> {
        use objc2_app_kit::{
            NSWorkspaceApplicationKey, NSWorkspaceDidActivateApplicationNotification,
        };
        use objc2_foundation::{NSNotification, NSOperationQueue};
        let observe = block2::RcBlock::new(|note: std::ptr::NonNull<NSNotification>| {
            // Read the event itself, even if activation has since moved to a pin.
            let app = unsafe {
                note.as_ref()
                    .userInfo()
                    .and_then(|info| info.objectForKey(NSWorkspaceApplicationKey))
            };
            if let Some(app) = app
                .and_then(|obj| obj.downcast::<NSRunningApplication>().ok())
                .filter(|app| *app != NSRunningApplication::currentApplication())
            {
                super::focus::activated(app);
            }
        });
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        Some(Self(unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(NSWorkspaceDidActivateApplicationNotification),
                None,
                Some(&NSOperationQueue::mainQueue()),
                &observe,
            )
        }))
    }
}

impl Drop for FocusObserver {
    fn drop(&mut self) {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        unsafe { center.removeObserver((*self.0).as_ref()) };
    }
}

// Called inside Tauri's UI dispatch, while the host window is still alive.
pub(super) fn focus_window(
    window: &tauri::WebviewWindow<tauri::DynRuntime>,
) -> Result<isize, String> {
    window
        .ns_window()
        .map(|ptr| ptr as isize)
        .map_err(|e| e.to_string())
}

pub(super) fn restore_focus(id: isize, previous: FocusTarget) {
    let app = NSApplication::sharedApplication(objc2::MainThreadMarker::new().unwrap());
    let key: *mut AnyObject = unsafe { msg_send![&*app, keyWindow] };
    if !app.isActive()
        || key.is_null()
        || key as isize != id
        || previous.isTerminated()
        || previous.isHidden()
    {
        return;
    }
    if objc2::available!(macos = 14.0) {
        app.yieldActivationToApplication(&previous);
    }
    previous.activateWithOptions(NSApplicationActivationOptions::empty());
}

pub fn capture(previous: Option<(i32, i32)>) -> Result<Frame, CaptureError> {
    capture_display(previous, None)
}

// A plain dispatch_sync to the main queue can run outside winit's dispatch
// scope. A CEF window getter would then wait for its own main thread.
// Queue it through Tauri, and only wait on the capture worker.
fn with_overlay<T: Send + 'static>(
    window: &tauri::WebviewWindow<tauri::DynRuntime>,
    action: impl FnOnce(&AnyObject) -> T + Send + 'static,
) -> Result<T, String> {
    use tauri::Manager;
    let (tx, rx) = std::sync::mpsc::channel();
    let overlay = window.clone();
    window
        .run_on_main_thread(move || {
            let result = overlay
                .ns_window()
                .map_err(|e| e.to_string())
                .and_then(|ptr| {
                    // The borrow is confined to the window's own UI callback.
                    let host =
                        unsafe { ptr.cast::<AnyObject>().as_ref() }.ok_or("截图窗口已关闭")?;
                    Ok(action(host))
                });
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(2))
        .map_err(|_| "截图窗口未及时响应，请重试")?
}

// A fully opaque fullscreen window makes macOS report the covered window as
// occluded. Chromium then stops painting scroll updates, even when we exclude
// the overlay in ScreenCaptureKit. Only the display layer needs this hint;
// captured pixels and the eventual pinned window stay at full opacity.
pub fn set_capture_overlay(
    window: &tauri::WebviewWindow<tauri::DynRuntime>,
    capturing: bool,
) -> Result<(), String> {
    with_overlay(window, move |host| {
        unsafe {
            STSetCaptureWindow(
                (host as *const AnyObject).cast_mut().cast(),
                i32::from(capturing),
            )
        };
    })
}

fn overlay_number(
    window: &tauri::WebviewWindow<tauri::DynRuntime>,
) -> Result<Option<u32>, CaptureError> {
    with_overlay(window, |host| {
        let number: isize = unsafe { msg_send![host, windowNumber] };
        u32::try_from(number).ok().filter(|id| *id != 0)
    })
    .map_err(Into::into)
}

pub fn capture_behind(
    window: &tauri::WebviewWindow<tauri::DynRuntime>,
    previous: (i32, i32),
    target: Option<(i32, i32)>,
    pixels: i32,
) -> Result<Frame, CaptureError> {
    let window_error = |e: tauri::Error| CaptureError::Other(e.to_string());
    let id = overlay_number(window)?.ok_or("截图窗口已关闭")?;
    if let Some((x, y)) = target {
        WheelTarget::find(id, x, y)?.send(x, y, pixels)?;
        thread::sleep(Duration::from_millis(220));
    }
    if objc2::available!(macos = 14.0) {
        match capture_display(Some(previous), Some(id)) {
            Err(CaptureError::Desktop(_)) => {}
            result => return result,
        }
    }
    // Older macOS still needs the overlay hidden for image capture only.
    window.hide().map_err(window_error)?;
    thread::sleep(Duration::from_millis(80));
    let captured = capture(Some(previous));
    set_capture_overlay(window, true)?;
    window.show().map_err(window_error)?;
    let _ = window.set_focus();
    captured
}

fn capture_display(
    previous: Option<(i32, i32)>,
    overlay: Option<u32>,
) -> Result<Frame, CaptureError> {
    unsafe {
        if !CGPreflightScreenCaptureAccess()
            && (previous.is_some() || !CGRequestScreenCaptureAccess())
        {
            return Err(CaptureError::ScreenRecording);
        }
        let pt = if let Some((x, y)) = previous {
            Point {
                x: x as f64 + 0.5,
                y: y as f64 + 0.5,
            }
        } else {
            let event = Owned::new(CGEventCreate(null_mut())).ok_or("无法获取鼠标位置")?;
            CGEventGetLocation(event.0)
        };
        let (mut id, mut count) = (0, 0);
        if CGGetDisplaysWithPoint(pt, 1, &mut id, &mut count) != 0 || count == 0 {
            return Err(CaptureError::Display("无法定位截图显示器"));
        }
        let bounds = CGDisplayBounds(id);
        let (x, y) = (bounds.origin.x as i32, bounds.origin.y as i32);
        if previous.is_some_and(|p| p != (x, y)) {
            return Err(CaptureError::Display("显示器布局已变化"));
        }
        if objc2::available!(macos = 14.0) {
            return modern_capture(id, bounds, overlay);
        }
        let image = Owned::new(CGDisplayCreateImage(id))
            .ok_or(CaptureError::Desktop("无法读取显示器画面"))?;
        render(image.0, bounds)
    }
}

// ScreenCaptureKit is loaded only on systems that provide SCScreenshotManager.
// Both completions run asynchronously. The caller is a blocking worker and
// receives owned pixels, never a borrowed CGImage from the callback.
unsafe fn modern_capture(
    id: u32,
    bounds: Rect,
    overlay: Option<u32>,
) -> Result<Frame, CaptureError> {
    use block2::RcBlock;
    use objc2::rc::{Allocated, Retained};
    use std::sync::{mpsc, OnceLock};

    extern "C" {
        fn dlopen(path: *const std::ffi::c_char, mode: i32) -> Ref;
    }
    static LOADED: OnceLock<bool> = OnceLock::new();
    if !*LOADED.get_or_init(|| {
        !dlopen(
            c"/System/Library/Frameworks/ScreenCaptureKit.framework/ScreenCaptureKit".as_ptr(),
            1,
        )
        .is_null()
    }) {
        return Err("无法加载 ScreenCaptureKit".into());
    }
    let (tx, rx) = mpsc::channel();
    let lookup = RcBlock::new(move |content: *mut AnyObject, _error: *mut AnyObject| {
        if content.is_null() {
            let _ = tx.send(Err(CaptureError::Desktop("无法获取显示器列表")));
            return;
        }
        let displays: *mut AnyObject = msg_send![content, displays];
        let count: usize = msg_send![displays, count];
        for index in 0..count {
            let display: *mut AnyObject = msg_send![displays, objectAtIndex:index];
            let display_id: u32 = msg_send![display, displayID];
            if display_id != id {
                continue;
            }
            let excluded: *mut AnyObject = if let Some(overlay) = overlay {
                let windows: *mut AnyObject = msg_send![content, windows];
                let count: usize = msg_send![windows, count];
                let found = (0..count).find_map(|i| {
                    let candidate: *mut AnyObject = msg_send![windows, objectAtIndex:i];
                    let number: u32 = msg_send![candidate, windowID];
                    (number == overlay).then_some(candidate)
                });
                let Some(window) = found else {
                    let _ = tx.send(Err(CaptureError::Desktop("未找到截图窗口")));
                    return;
                };
                msg_send![class!(NSArray), arrayWithObject:window]
            } else {
                msg_send![class!(NSArray), array]
            };
            let alloc: Allocated<AnyObject> = msg_send![class!(SCContentFilter), alloc];
            let filter: Retained<AnyObject> =
                msg_send![alloc, initWithDisplay:display, excludingWindows:excluded];
            let scale: f32 = msg_send![&*filter, pointPixelScale];
            let config: Retained<AnyObject> = msg_send![class!(SCStreamConfiguration), new];
            let width = (bounds.width * f64::from(scale)).round() as usize;
            let height = (bounds.height * f64::from(scale)).round() as usize;
            let _: () = msg_send![&*config, setWidth:width];
            let _: () = msg_send![&*config, setHeight:height];
            let _: () = msg_send![&*config, setShowsCursor:false];
            let done = tx.clone();
            let finish = RcBlock::new(move |image: Ref, _error: *mut AnyObject| {
                let result = if image.is_null() {
                    Err(CaptureError::Desktop("无法读取显示器画面"))
                } else {
                    render(image, bounds)
                };
                let _ = done.send(result);
            });
            let _: () = msg_send![class!(SCScreenshotManager), captureImageWithFilter:&*filter, configuration:&*config, completionHandler:&*finish];
            return;
        }
        let _ = tx.send(Err(CaptureError::Display("截图显示器已断开")));
    });
    let _: () = msg_send![class!(SCShareableContent), getShareableContentExcludingDesktopWindows:false, onScreenWindowsOnly:true, completionHandler:&*lookup];
    rx.recv_timeout(Duration::from_secs(5))
        .map_err(|_| "等待系统截图超时")?
}

fn render(image: Ref, bounds: Rect) -> Result<Frame, CaptureError> {
    let (x, y) = (bounds.origin.x as i32, bounds.origin.y as i32);
    unsafe {
        let (w, h) = (CGImageGetWidth(image), CGImageGetHeight(image));
        let color = Owned::new(CGColorSpaceCreateDeviceRGB()).ok_or("无法获取颜色空间")?;
        let mut rgba = vec![0u8; w * h * 4];
        // Big-endian RGBA, premultiplied alpha. The display image is opaque.
        let ctx = Owned::new(CGBitmapContextCreate(
            rgba.as_mut_ptr().cast(),
            w,
            h,
            8,
            w * 4,
            color.0,
            0x4001,
        ))
        .ok_or("无法创建截图缓冲区")?;
        CGContextDrawImage(
            ctx.0,
            Rect {
                origin: Point::default(),
                width: w as f64,
                height: h as f64,
            },
            image,
        );
        drop(ctx);
        Ok(Frame {
            x,
            y,
            width: w as u32,
            height: h as u32,
            scale: w as f64 / bounds.width,
            rgba,
        })
    }
}

#[path = "stream.rs"]
mod stream;

#[derive(Clone, Copy)]
struct WheelTarget {
    pid: i32,
    number: i32,
    bounds: Rect,
}

impl WheelTarget {
    fn find(overlay: u32, x: i32, y: i32) -> Result<Self, CaptureError> {
        let hit = on_main(move || unsafe { STWheelWindow(overlay, x, y) });
        if hit <= 0 || hit as u32 == overlay {
            return Err("选区下方没有可滚动的应用窗口".into());
        }
        unsafe {
            // kCGWindowListOptionIncludingWindow. Never fall through to a
            // different application if this window disappears during lookup.
            let list =
                Owned::new(CGWindowListCopyWindowInfo(8, hit as u32)).ok_or("无法获取滚动窗口")?;
            for index in 0..CFArrayGetCount(list.0) {
                let dict = CFArrayGetValueAtIndex(list.0, index);
                let (Some(pid), Some(id)) = (
                    number(dict, kCGWindowOwnerPID),
                    number(dict, kCGWindowNumber),
                ) else {
                    continue;
                };
                if pid <= 0 || id != hit || number(dict, kCGWindowLayer) != Some(0) {
                    continue;
                }
                let value = CFDictionaryGetValue(dict, kCGWindowBounds);
                let mut r = Rect::default();
                if value.is_null() || !CGRectMakeWithDictionaryRepresentation(value, &mut r) {
                    continue;
                }
                let target = Self {
                    pid,
                    number: id,
                    bounds: r,
                };
                if target.local(x, y).is_some() {
                    return Ok(target);
                }
            }
        }
        Err("选区下方没有可滚动的应用窗口".into())
    }

    fn local(&self, x: i32, y: i32) -> Option<Point> {
        let p = Point {
            x: x as f64 - self.bounds.origin.x,
            y: y as f64 - self.bounds.origin.y,
        };
        (p.x >= 0. && p.y >= 0. && p.x < self.bounds.width && p.y < self.bounds.height).then_some(p)
    }

    fn send(&self, x: i32, y: i32, pixels: i32) -> Result<(), CaptureError> {
        let local = self.local(x, y).ok_or("目标窗口位置已变化，请重新截图")?;
        unsafe {
            if !AXIsProcessTrusted() || !CGPreflightPostEventAccess() {
                return Err(CaptureError::Accessibility);
            }
            if STPostWheel(
                self.pid,
                self.number,
                local.x,
                local.y,
                self.bounds.height,
                pixels,
            ) == 0
            {
                return Err("无法为目标窗口创建滚动事件".into());
            }
        }
        Ok(())
    }
}

// Once CEF has keyboard focus, live display frames contain our app menu.
// Keep the original menu pixels for both preview and stitching.
#[derive(Clone)]
pub struct MenuBar {
    width: usize,
    pixels: std::sync::Arc<[u8]>,
}

impl MenuBar {
    pub fn snapshot(frame: &Frame) -> Self {
        let scale = frame.scale.max(1.);
        let height = unsafe { STMenuBarHeight(frame.x, frame.y, frame.width as f64 / scale) };
        let rows = ((height * scale).round() as usize).min(frame.height as usize);
        let width = frame.width as usize;
        Self {
            width,
            pixels: frame.rgba[..rows * width * 4].into(),
        }
    }

    pub fn restore(&self, pixels: &mut [u8], x: u32, y: u32, w: u32) {
        let (left, top, width) = (x as usize, y as usize, w as usize);
        if width == 0 || left + width > self.width || top * self.width * 4 >= self.pixels.len() {
            return;
        }
        let rows = self.pixels.chunks_exact(self.width * 4).skip(top);
        for (row, dest) in rows.zip(pixels.chunks_exact_mut(width * 4)) {
            dest.copy_from_slice(&row[left * 4..(left + width) * 4]);
        }
    }
}

pub struct LiveCapture {
    menu: MenuBar,
    region: [u32; 4],
    id: u32,
    target: Mutex<Option<(WheelTarget, std::time::Instant)>>,
    stream: stream::Stream,
}

impl LiveCapture {
    pub fn start(
        window: &tauri::WebviewWindow<tauri::DynRuntime>,
        origin: (i32, i32),
        scale: f64,
        region: [u32; 4],
        menu: MenuBar,
    ) -> Result<Self, CaptureError> {
        if !unsafe { AXIsProcessTrusted() && CGPreflightPostEventAccess() } {
            return Err(CaptureError::Accessibility);
        }
        let id = overlay_number(window)?.ok_or("截图窗口已关闭")?;
        Ok(Self {
            id,
            menu,
            region,
            target: Mutex::new(None),
            stream: stream::Stream::start(id, origin, scale, region)?,
        })
    }
    pub fn next(&self) -> Result<Option<Vec<u8>>, CaptureError> {
        let mut frame = self.stream.next()?;
        if let Some(pixels) = &mut frame {
            let [x, y, w, _] = self.region;
            self.menu.restore(pixels, x, y, w);
        }
        Ok(frame)
    }
    pub fn background(&self, w: u32, h: u32) -> Result<Option<Vec<u8>>, CaptureError> {
        let mut frame = self.stream.background(w, h)?;
        if let Some(pixels) = &mut frame {
            self.menu.restore(pixels, 0, 0, w);
        }
        Ok(frame)
    }
    pub fn idle(&self) {
        self.target.lock().unwrap().take();
    }
    pub fn wheel(
        &self,
        x: i32,
        y: i32,
        pixels: i32,
        stopped: &std::sync::atomic::AtomicBool,
    ) -> Result<(), CaptureError> {
        let mut current = self.target.lock().unwrap();
        if let Some((target, when)) = *current {
            if when.elapsed() < Duration::from_millis(150) && target.local(x, y).is_some() {
                return target.send(x, y, pixels);
            }
        }
        let next = WheelTarget::find(self.id, x, y)?;
        if current.is_some_and(|(prev, _)| prev.pid != next.pid || prev.number != next.number) {
            return Err("滚动窗口已切换，已停止采集".into());
        }
        *current = Some((next, std::time::Instant::now()));
        if stopped.load(std::sync::atomic::Ordering::Acquire) {
            return Ok(());
        }
        next.send(x, y, pixels)
    }
}

unsafe fn number(dict: Ref, key: Ref) -> Option<i32> {
    let num = CFDictionaryGetValue(dict, key);
    let mut result = 0i32;
    (!num.is_null() && CFNumberGetValue(num, 3, (&mut result as *mut i32).cast())).then_some(result)
}

unsafe fn attribute(element: Ref, name: &std::ffi::CStr) -> Option<Owned> {
    let key = Owned::new(CFStringCreateWithCString(
        null_mut(),
        name.as_ptr(),
        0x08000100,
    ))?;
    let mut result = null_mut();
    AXUIElementCopyAttributeValue(element, key.0, &mut result);
    Owned::new(result)
}

unsafe fn controls(pid: i32, x: i32, y: i32, out: &mut Vec<[i32; 4]>) -> Option<()> {
    if !AXIsProcessTrusted() {
        return None;
    }
    let app = Owned::new(AXUIElementCreateApplication(pid))?;
    AXUIElementSetMessagingTimeout(app.0, 0.08);
    let mut child = null_mut();
    AXUIElementCopyElementAtPosition(app.0, x as f32, y as f32, &mut child);
    let mut element = Owned::new(child)?;
    let start = std::time::Instant::now();
    for _ in 0..12 {
        AXUIElementSetMessagingTimeout(element.0, 0.05);
        if let (Some(position), Some(size)) = (
            attribute(element.0, c"AXPosition"),
            attribute(element.0, c"AXSize"),
        ) {
            let mut pt = Point::default();
            let mut dim = Point::default();
            if AXValueGetValue(position.0, 1, (&mut pt as *mut Point).cast())
                && AXValueGetValue(size.0, 2, (&mut dim as *mut Point).cast())
            {
                let r = [pt.x as i32, pt.y as i32, dim.x as i32, dim.y as i32];
                if contains(r, x, y) {
                    out.push(r);
                }
            }
        }
        if start.elapsed().as_millis() > 100 {
            break;
        }
        element = attribute(element.0, c"AXParent")?;
    }
    Some(())
}

fn contains([left, top, w, h]: [i32; 4], x: i32, y: i32) -> bool {
    left <= x && top <= y && x < left.saturating_add(w) && y < top.saturating_add(h)
}

pub fn elements(x: i32, y: i32) -> Vec<[i32; 4]> {
    let mut out = vec![];
    unsafe {
        // Front to back, on-screen windows excluding desktop elements.
        let Some(list) = Owned::new(CGWindowListCopyWindowInfo(1 | 16, 0)) else {
            return out;
        };
        for i in 0..CFArrayGetCount(list.0) {
            let dict = CFArrayGetValueAtIndex(list.0, i);
            let Some(pid) = number(dict, kCGWindowOwnerPID) else {
                continue;
            };
            if pid as u32 == std::process::id() || number(dict, kCGWindowLayer) != Some(0) {
                continue;
            }
            let bounds = CFDictionaryGetValue(dict, kCGWindowBounds);
            let mut r = Rect::default();
            if bounds.is_null() || !CGRectMakeWithDictionaryRepresentation(bounds, &mut r) {
                continue;
            }
            let rect = [
                r.origin.x as i32,
                r.origin.y as i32,
                r.width as i32,
                r.height as i32,
            ];
            if contains(rect, x, y) {
                out.push(rect);
                controls(pid, x, y, &mut out);
                break;
            }
        }
    }
    sorted(out)
}

extern "C" {
    static _dispatch_main_q: u8;
    fn pthread_main_np() -> i32;
    fn dispatch_sync_f(queue: Ref, context: Ref, work: extern "C" fn(Ref));
}

fn on_main<F: FnOnce() -> T + Send, T: Send>(work: F) -> T {
    extern "C" fn call<F: FnOnce() -> T, T>(data: Ref) {
        let (work, result) = unsafe { &mut *data.cast::<(Option<F>, Option<T>)>() };
        *result = Some(work.take().unwrap()());
    }
    if unsafe { pthread_main_np() } != 0 {
        return work();
    }
    let mut data = (Some(work), None::<T>);
    // Synchronous dispatch keeps the borrowed input and output alive until return.
    unsafe {
        dispatch_sync_f(
            std::ptr::addr_of!(_dispatch_main_q).cast_mut().cast(),
            &mut data as *mut _ as Ref,
            call::<F, T>,
        );
    }
    data.1.unwrap()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Pane {
    Recording,
    Accessibility,
}

impl Pane {
    fn url(self) -> &'static str {
        match self {
            Self::Recording => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            }
            Self::Accessibility => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
            }
        }
    }

    fn button(self) -> &'static str {
        match self {
            Self::Recording => "打开录屏设置",
            Self::Accessibility => "打开辅助功能设置",
        }
    }

    fn instructions(self) -> &'static str {
        match self {
            Self::Recording => "在「系统设置 → 隐私与安全性 → 录屏与系统录音」中打开 Super Toolbox 的开关。部分系统显示为「屏幕录制」。\n\n若列表里没有它，点「+」从「应用程序」中添加。授权后请从菜单栏退出 Super Toolbox，再重新打开。",
            Self::Accessibility => "在「系统设置 → 隐私与安全性 → 辅助功能」中允许 Super Toolbox，然后回到截图窗口重试。普通截图无需此权限。",
        }
    }
}

fn guidance(error: &CaptureError) -> (Option<Pane>, &'static str) {
    match error {
        CaptureError::ScreenRecording => (Some(Pane::Recording), Pane::Recording.instructions()),
        CaptureError::Accessibility => (Some(Pane::Accessibility), Pane::Accessibility.instructions()),
        CaptureError::Desktop(_) => (Some(Pane::Recording), "请确认显示器已连接并唤醒，再重试。若刚授予录屏权限，请从菜单栏退出 Super Toolbox 后重新打开。也可在「系统设置 → 隐私与安全性 → 录屏与系统录音」检查授权。"),
        CaptureError::Display(_) => (None, "请确认显示器已连接并唤醒，将鼠标移到要截取的屏幕上，再重新截图。"),
        CaptureError::Other(_) => (None, "请稍后重试。若仍然失败，请从菜单栏退出 Super Toolbox 后重新打开。"),
    }
}

// A global shortcut can fire before any CEF main window is ready, or while
// the app is running in the menu bar. Keep the dialog independent of WebView.
fn prompt(title: &str, detail: &str, buttons: &[&str]) -> Option<usize> {
    on_main(|| {
        use objc2_app_kit::NSAlert;
        let main = objc2::MainThreadMarker::new()?;
        let alert = NSAlert::new(main);
        alert.setMessageText(&NSString::from_str(title));
        let detail = detail.replace("Super Toolbox", crate::APP_NAME);
        alert.setInformativeText(&NSString::from_str(&detail));
        for button in buttons {
            alert.addButtonWithTitle(&NSString::from_str(button));
        }
        let cancel = if buttons.is_empty() {
            "知道了"
        } else {
            "取消"
        };
        alert
            .addButtonWithTitle(&NSString::from_str(cancel))
            .setKeyEquivalent(&NSString::from_str("\u{1b}"));
        unsafe {
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let _: () = msg_send![app, activateIgnoringOtherApps: true];
        }
        let index = (alert.runModal() as usize).checked_sub(1000)?;
        (index < buttons.len()).then_some(index)
    })
}

pub fn show_failure(error: &CaptureError, allow_retry: bool) -> bool {
    let (pane, instructions) = guidance(error);
    let mut buttons = Vec::new();
    if let Some(p) = pane {
        buttons.push(p.button());
    }
    if allow_retry
        && !matches!(
            error,
            CaptureError::ScreenRecording | CaptureError::Accessibility
        )
    {
        buttons.push("重新截图");
    }
    let title = if allow_retry {
        "无法截图"
    } else {
        "滚动截图已暂停"
    };
    let mut detail = format!("{}。\n\n{instructions}", error.message());
    if !allow_retry
        && matches!(
            error,
            CaptureError::Display(_) | CaptureError::ScreenRecording
        )
    {
        detail
            .push_str("\n\n已保留当前画面。请先保存需要的内容，按 Esc 退出当前截图后再重新截图。");
    }
    let Some(choice) = prompt(title, &detail, &buttons) else {
        return false;
    };
    if let Some(p) = pane.filter(|_| choice == 0) {
        if !std::process::Command::new("/usr/bin/open")
            .arg(p.url())
            .status()
            .is_ok_and(|status| status.success())
        {
            prompt("无法自动打开系统设置", p.instructions(), &[]);
        }
        return false;
    }
    allow_retry
}

#[cfg(test)]
mod guidance_tests {
    use super::*;

    #[test]
    fn menu_snapshot_only_replaces_intersecting_rows() {
        let menu = MenuBar {
            width: 4,
            pixels: (0..32).collect::<Vec<u8>>().into(),
        };
        let mut region = [99; 16];
        menu.restore(&mut region, 1, 1, 2);
        assert_eq!(region[..8], menu.pixels[20..28]);
        assert_eq!(region[8..], [99; 8]);
        let mut below = [42; 16];
        menu.restore(&mut below, 0, 2, 4);
        assert_eq!(below, [42; 16]);
        let mut desktop = [0; 48];
        menu.restore(&mut desktop, 0, 0, 4);
        assert_eq!(desktop[..32], menu.pixels[..]);
        assert_eq!(desktop[32..], [0; 16]);
    }

    #[test]
    fn window_relative_wheel_position_handles_displays_left_of_main() {
        let t = WheelTarget {
            pid: 1,
            number: 42,
            bounds: Rect {
                origin: Point { x: -1200., y: 37. },
                width: 960.,
                height: 720.,
            },
        };
        let p = t.local(-1170, 57).unwrap();
        assert_eq!((p.x, p.y), (30., 20.));
        assert!(t.local(-240, 38).is_none());
        assert!(t.local(-1180, 757).is_none());
    }

    #[test]
    fn permission_guides_open_only_the_corresponding_pane() {
        let (recording, hint) = guidance(&CaptureError::ScreenRecording);
        assert!(recording.unwrap().url().ends_with("?Privacy_ScreenCapture"));
        assert!(hint.contains("退出") && hint.contains("重新打开"));
        let (accessibility, _) = guidance(&CaptureError::Accessibility);
        assert!(accessibility
            .unwrap()
            .url()
            .ends_with("?Privacy_Accessibility"));
        assert_eq!(guidance(&CaptureError::Display("离线")).0, None);
        assert_eq!(guidance(&CaptureError::Other("超时".into())).0, None);
    }
}

pub fn copy_png(bytes: &[u8]) -> Result<(), String> {
    on_main(|| unsafe {
        let pasteboard: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
        let data: *mut AnyObject = msg_send![class!(NSData),dataWithBytes:bytes.as_ptr().cast::<c_void>(), length:bytes.len()];
        let kind = NSString::from_str("public.png");
        let _: isize = msg_send![pasteboard, clearContents];
        let copied: bool = msg_send![pasteboard,setData:data, forType:&*kind];
        if copied {
            Ok(())
        } else {
            Err("无法写入系统剪贴板".into())
        }
    })
}

pub fn save_dialog(format: &str) -> Result<Option<PathBuf>, String> {
    on_main(|| unsafe {
        let panel: *mut AnyObject = msg_send![class!(NSSavePanel), savePanel];
        let default = NSString::from_str(&filename(format));
        let _: () = msg_send![panel,setNameFieldStringValue:&*default];
        let result: isize = msg_send![panel, runModal];
        if result != 1 {
            return Ok(None);
        }
        let url: *mut AnyObject = msg_send![panel, URL];
        let path: *mut NSString = msg_send![url, path];
        let text = path.as_ref().ok_or("无法获取保存路径")?.to_string();
        Ok(Some(PathBuf::from(text)))
    })
}

#[repr(C)]
#[derive(Clone, Copy)]
struct EventId {
    class: u32,
    id: u32,
}

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn GetApplicationEventTarget() -> Ref;
    fn InstallEventHandler(
        target: Ref,
        handler: unsafe extern "C" fn(Ref, Ref, Ref) -> i32,
        count: u32,
        events: *const EventId,
        context: Ref,
        out: *mut Ref,
    ) -> i32;
    fn GetEventParameter(
        event: Ref,
        name: u32,
        kind: u32,
        out_type: *mut u32,
        size: u32,
        actual: *mut u32,
        data: Ref,
    ) -> i32;
    fn RegisterEventHotKey(
        key: u32,
        mods: u32,
        id: EventId,
        target: Ref,
        options: u32,
        out: *mut Ref,
    ) -> i32;
    fn UnregisterEventHotKey(hotkey: Ref) -> i32;
}

impl Shortcut {
    // Physical ANSI virtual key codes in alphabetical/numeric order.
    fn virtual_key(self) -> u32 {
        const LETTERS: [u32; 26] = [
            0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7,
            16, 6,
        ];
        const DIGITS: [u32; 10] = [29, 18, 19, 20, 21, 23, 22, 26, 28, 25];
        const FUNCTIONS: [u32; 12] = [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111];
        match self.key {
            b'A'..=b'Z' => LETTERS[(self.key - b'A') as usize],
            b'0'..=b'9' => DIGITS[(self.key - b'0') as usize],
            n => FUNCTIONS[(n - 1) as usize],
        }
    }
    fn flags(self) -> u32 {
        ((self.meta as u32) << 8)
            | ((self.shift as u32) << 9)
            | ((self.alt as u32) << 11)
            | ((self.ctrl as u32) << 12)
    }
}

const SIGNATURE: u32 = u32::from_be_bytes(*b"STbx");
struct Listener {
    shortcut: Shortcut,
    token: usize,
    callback: Callback,
}
static ACTIVE: Mutex<Option<Listener>> = Mutex::new(None);

unsafe extern "C" fn pressed(_: Ref, event: Ref, _: Ref) -> i32 {
    let mut id = EventId { class: 0, id: 0 };
    if GetEventParameter(
        event,
        u32::from_be_bytes(*b"----"),
        u32::from_be_bytes(*b"hkid"),
        null_mut(),
        std::mem::size_of::<EventId>() as u32,
        null_mut(),
        (&mut id as *mut EventId).cast(),
    ) != 0
        || id.class != SIGNATURE
    {
        return -9874; // eventNotHandledErr
    }
    let callback = ACTIVE
        .lock()
        .unwrap()
        .as_ref()
        .map(|listener| listener.callback.clone());
    if let Some(callback) = callback {
        let _ = thread::Builder::new().spawn(move || callback());
    }
    0
}

pub fn register(shortcut: Option<&str>, callback: Callback) -> Result<(), String> {
    let next = shortcut.map(parse).transpose()?;
    on_main(move || unsafe {
        static INSTALLED: std::sync::OnceLock<i32> = std::sync::OnceLock::new();
        menu::install();
        let mut active = ACTIVE.lock().unwrap();
        let Some(key) = next else {
            if let Some(listener) = active.as_ref() {
                if UnregisterEventHotKey(listener.token as Ref) != 0 {
                    return Err("无法注销截图快捷键".into());
                }
                *active = None;
            }
            return Ok(());
        };
        if let Some(old) = active.as_mut() {
            if old.shortcut == key {
                old.callback = callback;
                return Ok(());
            }
        }
        let target = GetApplicationEventTarget();
        let status = INSTALLED.get_or_init(|| {
            let event = EventId {
                class: u32::from_be_bytes(*b"keyb"),
                id: 5,
            };
            InstallEventHandler(target, pressed, 1, &event, null_mut(), null_mut())
        });
        if *status != 0 {
            return Err(format!("无法监听截图快捷键（{status}）"));
        }
        let mut token = null_mut();
        let id = EventId {
            class: SIGNATURE,
            id: key.virtual_key() | (key.flags() << 8),
        };
        let status = RegisterEventHotKey(key.virtual_key(), key.flags(), id, target, 0, &mut token);
        if status != 0 {
            return Err(format!("截图快捷键被占用或由系统保留（{status}）"));
        }
        if let Some(old) = active.as_ref() {
            if UnregisterEventHotKey(old.token as Ref) != 0 {
                UnregisterEventHotKey(token);
                return Err("无法注销原截图快捷键".into());
            }
        }
        *active = Some(Listener {
            shortcut: key,
            token: token as usize,
            callback,
        });
        Ok(())
    })
}
