//! The capture bridge only exists on the desktop loopback listener. An overlay gets
//! a random, short-lived ticket for its own frame, never the main session token.
use crate::capture_native as native;
#[path = "capture_ocr.rs"]
mod ocr;
use axum::{
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
type AppHandle = tauri::AppHandle<tauri::DynRuntime>;
use tauri::{
    Manager, PhysicalPosition, PhysicalRect, PhysicalSize, Url, WebviewUrl, WebviewWindowBuilder,
};
use uuid::Uuid;
type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

struct Shot {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale: f64,
    #[cfg(target_os = "macos")]
    menu: native::MenuBar,
    first: Option<Vec<u8>>,
    ready: Option<mpsc::Sender<()>>,
    pinned: bool,
    pin_bounds: Option<PhysicalRect<i32, u32>>,
    lowered: bool,
    live: Option<Arc<native::Live>>,
}
impl Shot {
    fn unit(&self) -> f64 {
        if cfg!(target_os = "macos") {
            self.scale
        } else {
            1.0
        }
    }
    fn target(&self, input: &Value) -> Result<(i32, i32)> {
        let (x, y) = (number(input, "x")?, number(input, "y")?);
        if x < 0 || y < 0 || x as u32 >= self.width || y as u32 >= self.height {
            return Err("坐标超出当前屏幕".into());
        }
        Ok((
            self.x + (x as f64 / self.unit()) as i32,
            self.y + (y as f64 / self.unit()) as i32,
        ))
    }
}

struct Session {
    shot: Mutex<Shot>,
    // Closing must not wait for a scroll capture holding the shot lock.
    focus: native::CaptureFocus,
}

#[derive(Default)]
struct Windows {
    opening: bool,
    shots: HashMap<String, Arc<Session>>,
}
struct Desktop {
    host: String,
    token: String,
    path: PathBuf,
    preferences: Mutex<Value>,
    windows: Mutex<Windows>,
    ocr: ocr::Worker,
    callback: Arc<dyn Fn() + Send + Sync>,
}
pub struct Trigger(pub Arc<dyn Fn() + Send + Sync>);

fn number(input: &Value, key: &str) -> Result<i32> {
    input[key]
        .as_f64()
        .filter(|v| v.is_finite() && v.abs() < 1_000_000.0)
        .map(|v| v.round() as i32)
        .ok_or_else(|| "坐标无效".into())
}
pub const DEFAULT_SHORTCUT: &str = if crate::DEBUG_CHANNEL {
    "Alt+Shift+A"
} else {
    "Alt+A"
};

fn register(prefs: &Value, cb: &Arc<dyn Fn() + Send + Sync>) -> Result<()> {
    let key = prefs["shortcut"].as_str().unwrap_or(DEFAULT_SHORTCUT);
    native::register((prefs["enabled"] != false).then_some(key), cb.clone())
}

pub fn setup(app: &AppHandle, data: PathBuf, host: String, token: String) {
    let path = data.join("desktop-capture.json");
    let mut preferences = fs::read(&path)
        .ok()
        .and_then(|v| serde_json::from_slice::<Value>(&v).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if crate::DEBUG_CHANNEL && preferences["shortcut"].is_null() {
        preferences["shortcut"] = json!(DEFAULT_SHORTCUT);
    }
    let handle = app.clone();
    let callback: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let app = handle.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let state = app.state::<Desktop>();
            {
                let mut w = state.windows.lock().unwrap();
                if w.opening
                    || w.shots
                        .values()
                        .any(|s| s.shot.try_lock().map_or(true, |s| !s.pinned))
                {
                    return;
                }
                w.opening = true;
            }
            // Keep the opening guard through the prompt so repeated hotkeys cannot
            // stack dialogs. No application lock is held during user interaction.
            while let Err(error) = open(&app, &state) {
                eprintln!("Cannot capture screen: {}", error.message());
                if !native::show_failure(&error, true) {
                    break;
                }
                // Give the window compositor time to remove the prompt.
                std::thread::sleep(Duration::from_millis(200));
            }
            state.windows.lock().unwrap().opening = false;
        });
    });
    app.manage(Trigger(callback.clone()));
    if let Err(reason) = register(&preferences, &callback) {
        preferences["error"] = json!(reason);
    }
    app.manage(Desktop {
        host,
        token,
        path,
        preferences: Mutex::new(preferences),
        windows: Mutex::default(),
        ocr: ocr::Worker::default(),
        callback: callback.clone(),
    });
}

pub fn routes(router: Router, app: AppHandle) -> Router {
    router.route(
        "/__capture/{op}",
        post(
            move |Path(op): Path<String>, headers: HeaderMap, body: Bytes| {
                let app = app.clone();
                async move {
                    let state = app.state::<Desktop>();
                    let ticket = headers
                        .get("x-capture-session")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if headers.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(&state.host)
                        || headers.get(header::ORIGIN).and_then(|v| v.to_str().ok())
                            != Some(format!("http://{}", state.host).as_str())
                        || (ticket != state.token
                            && !state.windows.lock().unwrap().shots.contains_key(ticket))
                    {
                        return StatusCode::FORBIDDEN.into_response();
                    }
                    let result = if op == "ocr" {
                        // Only a live overlay/pin ticket can submit pixels. Never hold
                        // a shot lock or the UI thread while the model is running.
                        if ticket == state.token {
                            return StatusCode::FORBIDDEN.into_response();
                        }
                        state
                            .ocr
                            .recognize(&app, body)
                            .await
                            .map(|v| Json(v).into_response())
                    } else {
                        let ticket = ticket.to_owned();
                        match tokio::task::spawn_blocking(move || {
                            dispatch(&app, &ticket, &op, body)
                        })
                        .await
                        {
                            Ok(result) => result,
                            Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                        }
                    };
                    let mut response = match result {
                        Ok(r) => r,
                        Err(e) => (StatusCode::BAD_REQUEST, e).into_response(),
                    };
                    response
                        .headers_mut()
                        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
                    response
                }
            },
        )
        .layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
    )
}

fn open(app: &AppHandle, state: &Desktop) -> std::result::Result<(), native::CaptureError> {
    let frame = native::capture(None);
    // Snapshot the menu before releasing its nested event loop. CEF must
    // be able to process window creation and errors even on capture failure.
    native::dismiss_after_frame();
    open_overlay(app, state, frame?).map_err(native::CaptureError::Other)
}

fn open_overlay(app: &AppHandle, state: &Desktop, frame: native::Frame) -> Result<()> {
    let scale = frame.scale.max(1.0);
    let ticket = Uuid::new_v4().to_string();
    let label = format!("capture-{ticket}");
    let url = Url::parse(&format!("http://{}/?capture", state.host)).map_err(err)?;
    let origin = url.origin();
    let config = json!({"ticket":ticket,"mac":cfg!(target_os="macos")});
    let init = format!(
        r#"if (location.origin==="http://{}") {{Object.defineProperty(window,"toolboxCapture",{{value:{config}}});}}"#,
        state.host
    );
    let (ready, painted) = mpsc::channel();
    let shot = Shot {
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
        scale,
        #[cfg(target_os = "macos")]
        menu: native::MenuBar::snapshot(&frame),
        first: Some(frame.rgba),
        ready: Some(ready),
        pinned: false,
        pin_bounds: None,
        lowered: false,
        live: None,
    };
    let session = Arc::new(Session {
        shot: Mutex::new(shot),
        focus: native::CaptureFocus::remember(),
    });
    state
        .windows
        .lock()
        .unwrap()
        .shots
        .insert(ticket.clone(), session);
    #[cfg(windows)]
    let menu_watch = native::watch_capture_menu();
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url));
    #[cfg(windows)]
    let builder = {
        use tauri_runtime_cef::{RuntimeStyle, WebviewWindowBuilderCefExt};
        builder
            .focused(false)
            .browser_runtime_style(RuntimeStyle::Alloy)
    };
    // Give the webview keyboard focus only after the frozen menu is on top.
    #[cfg(target_os = "macos")]
    let builder = builder.focused(false);
    let result = builder
        .title(format!("{} · 截图", crate::APP_NAME))
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .shadow(false)
        .visible(false)
        .inner_size(frame.width as f64 / scale, frame.height as f64 / scale)
        .on_navigation(move |next| {
            next.origin() == origin && next.path() == "/" && next.query() == Some("capture")
        })
        .initialization_script(init)
        .build();
    let window = match result {
        Ok(w) => w,
        Err(e) => {
            state.windows.lock().unwrap().shots.remove(&ticket);
            return Err(err(e));
        }
    };
    let handle = app.clone();
    window.on_window_event(move |ev| {
        if matches!(ev, tauri::WindowEvent::Destroyed) {
            native::pin_closed(&label);
            handle
                .state::<Desktop>()
                .windows
                .lock()
                .unwrap()
                .shots
                .remove(&ticket);
        }
    });
    #[cfg(windows)]
    let position = PhysicalPosition::new(frame.x, frame.y);
    #[cfg(target_os = "macos")]
    let position = tauri::LogicalPosition::new(frame.x as f64, frame.y as f64);
    if let Err(e) = window
        .set_position(position)
        .and_then(|_| window.set_size(PhysicalSize::new(frame.width, frame.height)))
    {
        let _ = window.destroy();
        return Err(err(e));
    }
    #[cfg(windows)]
    let staged = match native::stage_overlay(&window, &menu_watch) {
        Ok(staged) => staged,
        Err(e) => {
            let _ = window.destroy();
            return Err(e);
        }
    };
    // Only expose the overlay once its canvas (or error view) is ready. A
    // destroyed window drops its sender and a broken page must not trap input.
    match painted.recv_timeout(Duration::from_secs(5)) {
        Ok(()) => {}
        Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let _ = window.destroy();
            return Err("截图界面加载超时".into());
        }
    }
    #[cfg(target_os = "macos")]
    if let Err(error) = native::set_capture_overlay(&window, true) {
        let _ = window.destroy();
        return Err(error);
    }
    #[cfg(windows)]
    let shown = native::reveal_overlay(&window, staged);
    #[cfg(target_os = "macos")]
    let shown = window.show();
    // Window activation and CEF's keyboard focus are separate. Without
    // focusing the webview, Esc may go to the previous view until a click.
    if let Err(e) = shown
        .and_then(|_| window.set_focus())
        .and_then(|_| window.as_ref().set_focus())
    {
        let _ = window.destroy();
        return Err(err(e));
    }
    Ok(())
}

fn restore_layer(window: &tauri::WebviewWindow<tauri::DynRuntime>, shot: &mut Shot) -> Result<()> {
    #[cfg(target_os = "macos")]
    native::set_capture_overlay(window, !shot.pinned)?;
    #[cfg(windows)]
    window.set_always_on_top(true).map_err(err)?;
    shot.lowered = false;
    Ok(())
}

fn pin_size(input: &Value, scale: f64, limit: PhysicalSize<u32>) -> Result<PhysicalSize<u32>> {
    // Keep the context menu usable even for a tiny crop on a Retina/HiDPI display.
    let minimum = tauri::LogicalSize::new(128., 112.).to_physical::<u32>(scale);
    let width = number(input, "width")?.max(0) as u32;
    let height = number(input, "height")?.max(0) as u32;
    Ok(PhysicalSize::new(
        width.max(minimum.width).min(limit.width),
        height.max(minimum.height).min(limit.height),
    ))
}

fn editor_bounds(work: &PhysicalRect<i32, u32>) -> PhysicalRect<i32, u32> {
    let dx = work.size.width / 20;
    let dy = work.size.height / 20;
    PhysicalRect {
        position: PhysicalPosition::new(work.position.x + dx as i32, work.position.y + dy as i32),
        size: PhysicalSize::new(work.size.width - 2 * dx, work.size.height - 2 * dy),
    }
}

fn edit_pin(
    window: &tauri::WebviewWindow<tauri::DynRuntime>,
    shot: &mut Shot,
    editing: bool,
) -> Result<()> {
    let apply = |bounds: PhysicalRect<i32, u32>| {
        window
            .set_position(bounds.position)
            .and_then(|_| window.set_size(bounds.size))
            .map_err(err)
    };
    match (editing, shot.pin_bounds) {
        (true, None) => {
            let monitor = window
                .current_monitor()
                .map_err(err)?
                .ok_or("无法定位钉图显示器")?;
            let original = PhysicalRect {
                position: window.outer_position().map_err(err)?,
                size: window.inner_size().map_err(err)?,
            };
            if let Err(e) = apply(editor_bounds(monitor.work_area())) {
                let _ = apply(original);
                return Err(e);
            }
            let _ = window.set_shadow(false);
            shot.pin_bounds = Some(original);
        }
        (false, Some(original)) => {
            apply(original)?;
            let _ = window.set_shadow(true);
            shot.pin_bounds = None;
        }
        _ => {}
    }
    Ok(())
}

fn pixels(bytes: Vec<u8>, shot: &Shot) -> Result<Response> {
    raw_pixels((bytes, shot.width, shot.height))
}

fn raw_pixels((bytes, width, height): (Vec<u8>, u32, u32)) -> Result<Response> {
    Response::builder()
        .header("x-width", width)
        .header("x-height", height)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .body(Body::from(bytes))
        .map_err(err)
}

fn update(state: &Desktop, input: &Value, tools_only: bool) -> Result<Response> {
    let mut prefs = state.preferences.lock().unwrap();
    let mut next = prefs.clone();
    for field in [
        "shortcut",
        "enabled",
        "directory",
        "smart",
        "magnifier",
        "remember",
        "format",
        "autoMark",
        "tools",
        "watermark",
    ] {
        if tools_only && field != "tools" && field != "watermark" {
            continue;
        }
        if let Some(value) = input.get(field) {
            next[field] = value.clone();
        }
    }
    let folder = next["directory"].as_str().unwrap_or_default();
    if !tools_only
        && input.get("directory").is_some()
        && prefs["directory"] != next["directory"]
        && !folder.is_empty()
        && !PathBuf::from(folder).is_dir()
    {
        return Err("保存目录不存在，请选择当前设备上的目录".into());
    }
    let reset = !tools_only
        && (input.get("shortcut").is_some() || input.get("enabled").is_some())
        && (prefs["enabled"] != next["enabled"]
            || prefs["shortcut"] != next["shortcut"]
            || prefs.get("error").is_some());
    if reset {
        next.as_object_mut().unwrap().remove("error");
    }
    let mut saved = next.clone();
    saved.as_object_mut().unwrap().remove("error");
    let data = serde_json::to_vec(&saved).map_err(err)?;
    if data.len() > 128 * 1024 {
        return Err("截图偏好设置超出限制".into());
    }
    if let Some(parent) = state.path.parent() {
        fs::create_dir_all(parent).map_err(err)?;
    }
    let tmp = state.path.with_extension("tmp");
    fs::write(&tmp, data).map_err(err)?;
    if reset {
        if let Err(e) = register(&next, &state.callback) {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
    }
    if let Err(e) = fs::rename(&tmp, &state.path) {
        if reset {
            let _ = register(&prefs, &state.callback);
        }
        return Err(err(e));
    }
    *prefs = next.clone();
    Ok(Json(next).into_response())
}

fn dispatch(app: &AppHandle, ticket: &str, op: &str, body: Bytes) -> Result<Response> {
    let state = app.state::<Desktop>();
    let input = if matches!(op, "copy" | "save") {
        Value::Null
    } else {
        let limit = if op == "copyText" {
            4 * 1024 * 1024
        } else {
            128 * 1024
        };
        if body.len() > limit {
            return Err("参数过长".into());
        }
        serde_json::from_slice(&body).map_err(err)?
    };
    let done = || Ok(Json(true).into_response());
    if op == "preferences" {
        return Ok(Json(state.preferences.lock().unwrap().clone()).into_response());
    }
    if ticket == state.token {
        return match op {
            "update" => update(&state, &input, false),
            "start" => {
                (state.callback)();
                done()
            }
            _ => Err("未进入截图".into()),
        };
    }
    let id = format!("capture-{ticket}");
    let window = app.get_webview_window(&id).ok_or("截图已结束")?;
    if op == "persist" {
        return update(&state, &input, true);
    }
    let session = state
        .windows
        .lock()
        .unwrap()
        .shots
        .get(ticket)
        .cloned()
        .ok_or("截图已结束")?;
    if op == "copyText" {
        let text = input["text"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("没有可复制的文字")?;
        arboard::Clipboard::new()
            .and_then(|mut clipboard| clipboard.set_text(text))
            .map_err(|_| "无法写入系统剪贴板，请稍后重试")?;
        return done();
    }
    if op == "close" {
        if let Ok(shot) = session.shot.try_lock() {
            if let Some(live) = &shot.live {
                live.stop();
            }
        }
        session.focus.restore(&window);
        window.destroy().map_err(err)?;
        return done();
    }
    let mut shot = session.shot.lock().unwrap();
    if shot.lowered && matches!(op, "frame" | "liveStart" | "hideCopy") {
        restore_layer(&window, &mut shot)?;
    }
    match op {
        "first" => pixels(shot.first.take().ok_or("画面已读取")?, &shot),
        "ready" => {
            if let Some(sender) = shot.ready.take() {
                sender.send(()).map_err(|_| "截图已结束")?;
            }
            done()
        }
        "elements" if !shot.pinned => {
            let (x, y) = shot.target(&input)?;
            let u = shot.unit();
            #[cfg(windows)]
            let boxes = native::elements(window.hwnd().map_err(err)?.0 as isize, x, y);
            #[cfg(target_os = "macos")]
            let boxes = native::elements(x, y);
            let rects: Vec<_> = boxes
                .into_iter()
                .map(|[x, y, w, h]| {
                    [x - shot.x, y - shot.y, w, h].map(|v| (v as f64 * u).round() as i32)
                })
                .collect();
            Ok(Json(rects).into_response())
        }
        "liveStart" if !shot.pinned && shot.live.is_none() => {
            #[cfg(target_os = "macos")]
            if !objc2::available!(macos = 14.0) {
                return Ok(StatusCode::NO_CONTENT.into_response());
            }
            let x = number(&input, "x")? as u32;
            let y = number(&input, "y")? as u32;
            let w = number(&input, "width")? as u32;
            let h = number(&input, "height")? as u32;
            if w < 8
                || h < 16
                || w > 32760
                || h > 32760
                || w * h > 48_000_000
                || x.saturating_add(w) > shot.width
                || y.saturating_add(h) > shot.height
            {
                return Err("请重新框选有效的滚动区域".into());
            }
            match native::Live::start(
                &window,
                (shot.x, shot.y),
                shot.scale,
                [x, y, w, h],
                #[cfg(target_os = "macos")]
                shot.menu.clone(),
            ) {
                Ok(live) => {
                    shot.live = Some(Arc::new(live));
                    done()
                }
                #[cfg(target_os = "macos")]
                Err(e @ native::CaptureError::Accessibility) => {
                    shot.lowered = window.set_always_on_top(false).is_ok();
                    drop(shot);
                    native::show_failure(&e, false);
                    Err("请授权辅助功能后重新截图".into())
                }
                Err(e) => {
                    eprintln!("Live capture unavailable: {}", e.message());
                    Ok(StatusCode::NO_CONTENT.into_response())
                }
            }
        }
        "liveStop" if !shot.pinned => {
            if let Some(live) = &shot.live {
                live.stop();
            }
            done()
        }
        "liveInput" if !shot.pinned => {
            let live = shot.live.as_ref().ok_or("实时截图未开始")?;
            let [left, top, w, h] = live.region;
            let (x, y) = (number(&input, "x")? as u32, number(&input, "y")? as u32);
            if !(left..left + w).contains(&x) || !(top..top + h).contains(&y) {
                return Err("滚动位置超出选区".into());
            }
            live.input(
                shot.target(&input)?,
                number(&input, "delta")?.clamp(-360, 360),
                input["auto"] == true,
            )?;
            done()
        }
        "liveBackground" if !shot.pinned => {
            let live = shot.live.clone().ok_or("实时截图已结束")?;
            let screen = [shot.width, shot.height];
            drop(shot);
            match live.background(screen)? {
                Some(frame) => raw_pixels(frame),
                None => Ok(StatusCode::NO_CONTENT.into_response()),
            }
        }
        "liveView" | "livePreview" if !shot.pinned => {
            let live = shot.live.clone().ok_or("实时截图已结束")?;
            drop(shot);
            if op == "livePreview" {
                return raw_pixels(live.preview());
            }
            let (frame, height, notice, prepended) = live.view()?;
            Response::builder()
                .header("x-height", height)
                .header("x-notice", notice)
                .header("x-prepended", if prepended { "1" } else { "0" })
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .body(Body::from(frame.unwrap_or_default()))
                .map_err(err)
        }
        "liveFinish" if !shot.pinned => {
            let live = shot.live.as_ref().ok_or("实时截图已结束")?;
            let image = live.finish()?;
            shot.live = None;
            raw_pixels(image)
        }
        "frame" if !shot.pinned && shot.live.is_none() => {
            let (x, y) = shot.target(&input)?;
            let target = (input["auto"] == true).then_some((x, y));
            let delta = if input["up"] == true { -120 } else { 120 };
            let previous = (shot.x, shot.y);
            #[cfg(windows)]
            let captured = {
                window.set_content_protected(true).map_err(err)?;
                let result = (|| {
                    std::thread::sleep(Duration::from_millis(80));
                    if let Some((x, y)) = target {
                        native::scroll(window.hwnd().map_err(err)?.0 as isize, x, y, delta)?;
                        std::thread::sleep(Duration::from_millis(250));
                    }
                    native::capture(Some(previous))
                })();
                window.set_content_protected(false).map_err(err)?;
                result
            };
            #[cfg(target_os = "macos")]
            let captured = native::capture_behind(&window, previous, target, delta);
            let result = captured.and_then(|frame| {
                if frame.width != shot.width || frame.height != shot.height {
                    Err(native::CaptureError::Display("显示器尺寸发生变化"))
                } else {
                    Ok(frame)
                }
            });
            match result {
                Ok(frame) => {
                    #[cfg(target_os = "macos")]
                    let frame = {
                        let mut frame = frame;
                        shot.menu.restore(&mut frame.rgba, 0, 0, frame.width);
                        frame
                    };
                    pixels(frame.rgba, &shot)
                }
                Err(error) => {
                    // Keep the stitched image while allowing System Settings to
                    // appear above the overlay. The next frame or pin restores it.
                    shot.lowered = window.set_always_on_top(false).is_ok();
                    drop(shot);
                    native::show_failure(&error, false);
                    // The overlay must pause without showing a duplicate error.
                    Ok(StatusCode::NO_CONTENT.into_response())
                }
            }
        }
        "hideCopy" if !shot.pinned => {
            drop(shot);
            session.focus.restore(&window);
            window.hide().map_err(err)?;
            done()
        }
        "recoverCopy" if !shot.pinned => {
            #[cfg(target_os = "macos")]
            restore_layer(&window, &mut shot)?;
            window.show().map_err(err)?;
            window.set_focus().map_err(err)?;
            window.as_ref().set_focus().map_err(err)?;
            done()
        }
        "copy" => {
            if !body.starts_with(b"\x89PNG\r\n\x1a\n") {
                return Err("需要 PNG 图片".into());
            }
            native::copy_png(&body)?;
            done()
        }
        "save" => {
            let format = if body.starts_with(b"\x89PNG\r\n\x1a\n") {
                "png"
            } else if body.starts_with(&[0xff, 0xd8, 0xff]) {
                "jpeg"
            } else {
                return Err("图片格式错误".into());
            };
            let folder = state.preferences.lock().unwrap()["directory"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            if folder.is_empty() {
                let _ = window.set_always_on_top(false);
                let dialog = native::save_dialog(format);
                restore_layer(&window, &mut shot)?;
                let Some(file) = dialog? else {
                    return Ok(Json(false).into_response());
                };
                fs::write(file, body).map_err(err)?;
            } else {
                use std::io::Write;
                let name = format!("截图-{}.{}", Uuid::new_v4(), format);
                fs::File::create_new(PathBuf::from(folder).join(name))
                    .map_err(err)?
                    .write_all(&body)
                    .map_err(err)?;
            }
            done()
        }
        "pin" | "resize" if shot.pin_bounds.is_none() && shot.live.is_none() => {
            let size = pin_size(
                &input,
                window.scale_factor().map_err(err)?,
                PhysicalSize::new(shot.width, shot.height),
            )?;
            window.set_size(size).map_err(err)?;
            if !shot.pinned {
                #[cfg(target_os = "macos")]
                native::set_capture_overlay(&window, false)?;
                #[cfg(windows)]
                if shot.lowered {
                    window.set_always_on_top(true).map_err(err)?;
                }
                shot.lowered = false;
                let _ = window.set_title(&format!("{} · 钉图", crate::APP_NAME));
                let _ = window.center();
                session.focus.pin(&window)?;
                let _ = window.set_shadow(true);
                shot.pinned = true;
            }
            done()
        }
        "editPin" if shot.pinned => {
            let editing = input["editing"].as_bool().ok_or("钉图编辑状态无效")?;
            edit_pin(&window, &mut shot, editing)?;
            done()
        }
        "drag" if shot.pinned && shot.pin_bounds.is_none() => {
            window.start_dragging().map_err(err)?;
            done()
        }
        _ => Err("未知截图操作".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_pins_fit_the_menu_without_exceeding_the_display() {
        let input = json!({"width":30, "height":9000});
        let limit = PhysicalSize::new(1920, 1080);
        assert_eq!(
            pin_size(&input, 2., limit).unwrap(),
            PhysicalSize::new(256, 1080)
        );
        let tiny = PhysicalSize::new(100, 60);
        assert_eq!(pin_size(&input, 1., tiny).unwrap(), tiny);
    }

    #[test]
    fn pin_editor_uses_the_current_work_area_in_physical_pixels() {
        let work = PhysicalRect {
            position: PhysicalPosition::new(-2560, 60),
            size: PhysicalSize::new(2560, 1400),
        };
        let bounds = editor_bounds(&work);
        assert_eq!(bounds.position, PhysicalPosition::new(-2432, 130));
        assert_eq!(bounds.size, PhysicalSize::new(2304, 1260));
    }
}
