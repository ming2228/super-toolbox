use super::{filename, parse, sorted, Callback, Frame, Shortcut};
use objc2::{class, msg_send, runtime::AnyObject};
use objc2_foundation::NSString;
use std::{ffi::c_void, path::PathBuf, ptr::null_mut, sync::Mutex, thread};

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
    fn CGEventCreateScrollWheelEvent(source: Ref, units: u32, count: u32, first: i32, ...) -> Ref;
    fn CGEventSetLocation(event: Ref, pt: Point);
    fn CGEventPost(tap: u32, event: Ref);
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

pub fn capture(previous: Option<(i32, i32)>) -> Result<Frame, String> {
    unsafe {
        if !CGPreflightScreenCaptureAccess() && !CGRequestScreenCaptureAccess() {
            return Err(
                "请在系统设置 → 隐私与安全性 → 屏幕录制中允许 Super Toolbox，然后重新启动应用"
                    .into(),
            );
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
            return Err("无法定位截图显示器".into());
        }
        let bounds = CGDisplayBounds(id);
        let (x, y) = (bounds.origin.x as i32, bounds.origin.y as i32);
        if previous.is_some_and(|p| p != (x, y)) {
            return Err("显示器布局已变更，请重新截图".into());
        }
        if objc2::available!(macos = 14.0) {
            return modern_capture(id, bounds);
        }
        let image =
            Owned::new(CGDisplayCreateImage(id)).ok_or("无法读取显示器，请检查屏幕录制权限")?;
        render(image.0, bounds)
    }
}

// ScreenCaptureKit is loaded only on systems that provide SCScreenshotManager.
// Both completions run asynchronously. The caller is a blocking worker and
// receives owned pixels, never a borrowed CGImage from the callback.
unsafe fn modern_capture(id: u32, bounds: Rect) -> Result<Frame, String> {
    use block2::RcBlock;
    use objc2::rc::{Allocated, Retained};
    use std::{
        sync::{mpsc, OnceLock},
        time::Duration,
    };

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
            let _ = tx.send(Err("无法获取显示器列表，请检查屏幕录制权限".into()));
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
            let empty: *mut AnyObject = msg_send![class!(NSArray), array];
            let alloc: Allocated<AnyObject> = msg_send![class!(SCContentFilter), alloc];
            let filter: Retained<AnyObject> =
                msg_send![alloc, initWithDisplay:display, excludingWindows:empty];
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
                    Err("无法读取显示器，请检查屏幕录制权限".into())
                } else {
                    render(image, bounds)
                };
                let _ = done.send(result);
            });
            let _: () = msg_send![class!(SCScreenshotManager), captureImageWithFilter:&*filter, configuration:&*config, completionHandler:&*finish];
            return;
        }
        let _ = tx.send(Err("显示器已断开，请重新截图".into()));
    });
    let _: () = msg_send![class!(SCShareableContent), getShareableContentExcludingDesktopWindows:false, onScreenWindowsOnly:true, completionHandler:&*lookup];
    rx.recv_timeout(Duration::from_secs(5))
        .map_err(|_| "等待系统截图超时")?
}

fn render(image: Ref, bounds: Rect) -> Result<Frame, String> {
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

pub fn scroll(x: i32, y: i32) -> Result<(), String> {
    unsafe {
        if !AXIsProcessTrusted() {
            return Err(
                "自动滚动需要在系统设置 → 隐私与安全性 → 辅助功能中允许 Super Toolbox".into(),
            );
        }
        let event = Owned::new(CGEventCreateScrollWheelEvent(null_mut(), 1, 1, -3))
            .ok_or("无法创建滚动事件")?;
        CGEventSetLocation(
            event.0,
            Point {
                x: x as f64,
                y: y as f64,
            },
        );
        CGEventPost(0, event.0);
        Ok(())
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
