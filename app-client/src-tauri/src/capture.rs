//! The capture bridge only exists on the desktop loopback listener. An overlay gets
//! a random, short-lived ticket for its own frame, never the main session token.
use crate::capture_native as native;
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
    sync::{Arc, Mutex},
    time::Duration,
};
type AppHandle = tauri::AppHandle<tauri::DynRuntime>;
use tauri::{Manager, PhysicalPosition, PhysicalSize, Url, WebviewUrl, WebviewWindowBuilder};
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
    first: Option<Vec<u8>>,
    pinned: bool,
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

#[derive(Default)]
struct Windows {
    opening: bool,
    shots: HashMap<String, Arc<Mutex<Shot>>>,
}
struct Desktop {
    host: String,
    token: String,
    path: PathBuf,
    preferences: Mutex<Value>,
    windows: Mutex<Windows>,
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
fn register(prefs: &Value, cb: &Arc<dyn Fn() + Send + Sync>) -> Result<()> {
    let key = prefs["shortcut"].as_str().unwrap_or("Alt+A");
    native::register((prefs["enabled"] != false).then_some(key), cb.clone())
}

pub fn setup(app: &AppHandle, data: PathBuf, host: String, token: String) {
    let path = data.join("desktop-capture.json");
    let mut preferences = fs::read(&path)
        .ok()
        .and_then(|v| serde_json::from_slice::<Value>(&v).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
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
                        .any(|s| s.try_lock().map_or(true, |s| !s.pinned))
                {
                    return;
                }
                w.opening = true;
            }
            let result = open(&app, &state);
            state.windows.lock().unwrap().opening = false;
            if let Err(reason) = result {
                eprintln!("Cannot capture screen: {reason}");
                crate::tray::restore(&app);
                let message = json!(format!("无法截图：{reason}"));
                for (name, view) in app.webview_windows() {
                    if name.starts_with("main") {
                        let _ = view.eval(format!("window.alert({message})"));
                    }
                }
            }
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
                    let ticket = ticket.to_owned();
                    let result =
                        tokio::task::spawn_blocking(move || dispatch(&app, &ticket, &op, body))
                            .await;
                    let mut response = match result {
                        Ok(Ok(r)) => r,
                        Ok(Err(e)) => (StatusCode::BAD_REQUEST, e).into_response(),
                        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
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

fn open(app: &AppHandle, state: &Desktop) -> Result<()> {
    let frame = native::capture(None)?;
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
    let shot = Shot {
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
        scale,
        first: Some(frame.rgba),
        pinned: false,
    };
    state
        .windows
        .lock()
        .unwrap()
        .shots
        .insert(ticket.clone(), Arc::new(Mutex::new(shot)));
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url));
    #[cfg(windows)]
    let builder = {
        use tauri_runtime_cef::{RuntimeStyle, WebviewWindowBuilderCefExt};
        builder.browser_runtime_style(RuntimeStyle::Alloy)
    };
    let result = builder
        .title("Super Toolbox · 截图")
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
        .and_then(|_| window.show())
        .and_then(|_| window.set_focus())
    {
        let _ = window.destroy();
        return Err(err(e));
    }
    Ok(())
}

fn pixels(bytes: Vec<u8>, shot: &Shot) -> Result<Response> {
    Response::builder()
        .header("x-width", shot.width)
        .header("x-height", shot.height)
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
        if body.len() > 128 * 1024 {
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
    if op == "close" {
        window.destroy().map_err(err)?;
        return done();
    }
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
    let mut shot = session.lock().unwrap();
    match op {
        "first" => pixels(shot.first.take().ok_or("画面已读取")?, &shot),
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
        "frame" if !shot.pinned => {
            let (x, y) = shot.target(&input)?;
            #[cfg(windows)]
            window.set_content_protected(true).map_err(err)?;
            #[cfg(target_os = "macos")]
            window.hide().map_err(err)?;
            let captured = (|| {
                std::thread::sleep(Duration::from_millis(80));
                if input["auto"] == true {
                    #[cfg(windows)]
                    native::scroll(window.hwnd().map_err(err)?.0 as isize, x, y)?;
                    #[cfg(target_os = "macos")]
                    native::scroll(x, y)?;
                    std::thread::sleep(Duration::from_millis(250));
                }
                native::capture(Some((shot.x, shot.y)))
            })();
            #[cfg(windows)]
            window.set_content_protected(false).map_err(err)?;
            #[cfg(target_os = "macos")]
            {
                window.show().map_err(err)?;
                let _ = window.set_focus();
            }
            let f = captured?;
            if f.width != shot.width || f.height != shot.height {
                return Err("显示器尺寸发生变化，请重新截图".into());
            }
            pixels(f.rgba, &shot)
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
                let _ = window.set_always_on_top(true);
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
        "pin" | "resize" => {
            let width = number(&input, "width")?.clamp(110, shot.width as i32);
            let height = number(&input, "height")?.clamp(70, shot.height as i32);
            window
                .set_size(PhysicalSize::new(width as u32, height as u32))
                .map_err(err)?;
            if !shot.pinned {
                let _ = window.set_title("Super Toolbox · 钉图");
                let _ = window.center();
                shot.pinned = true;
            }
            done()
        }
        "drag" if shot.pinned => {
            window.start_dragging().map_err(err)?;
            done()
        }
        _ => Err("未知截图操作".into()),
    }
}
