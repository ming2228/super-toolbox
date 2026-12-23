use crate::autostart;
use node_tools_server::McpTray;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, Runtime,
};

static EXITING: AtomicBool = AtomicBool::new(false);

type Create<R> = dyn Fn(&AppHandle<R>, String, bool) -> tauri::Result<()> + Send + Sync;

pub struct MainWindow<R: Runtime> {
    label: std::sync::Mutex<String>,
    restoring: AtomicBool,
    create: Box<Create<R>>,
}

impl<R: Runtime> MainWindow<R> {
    pub fn new(create: impl Fn(&AppHandle<R>, String, bool) -> tauri::Result<()> + Send + Sync + 'static) -> Self {
        Self {
            label: std::sync::Mutex::new("main".into()),
            restoring: AtomicBool::new(false),
            create: Box::new(create),
        }
    }
}

fn current<R: Runtime>(app: &AppHandle<R>) -> String {
    app.state::<MainWindow<R>>().label.lock().unwrap().clone()
}

pub fn restore<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    if app.state::<MainWindow<R>>().restoring.swap(true, Ordering::AcqRel) {
        return;
    }
    // CEF URL queries need the UI thread to service them. Never wait on that thread.
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<MainWindow<R>>();
        let label = current(&app);
        let old = app.get_webview_window(&label);
        if !EXITING.load(Ordering::Acquire) && old.as_ref().is_none_or(|w| w.url().is_err()) {
            // Give the replacement a fresh label until the old native host has gone away.
            let next = format!("main-{}", uuid::Uuid::new_v4());
            match (state.create)(&app, next.clone(), false) {
                Ok(()) => {
                    *state.label.lock().unwrap() = next;
                    if let Some(stale) = old {
                        let _ = stale.destroy();
                    }
                }
                Err(e) => eprintln!("Cannot recreate Super Toolbox: {e}"),
            }
        }
        if !EXITING.load(Ordering::Acquire) {
            show(&app);
        }
        state.restoring.store(false, Ordering::Release);
    });
}

fn show<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(&current(app)) {
        #[cfg(target_os = "macos")]
        {
            let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
            let _ = app.show();
        }
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn hide<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(&current(app)) {
        if let Err(e) = window.hide() {
            eprintln!("Cannot hide Super Toolbox: {e}");
            return;
        }
        #[cfg(target_os = "macos")]
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }
}

#[cfg(target_os = "macos")]
fn confirm_exit() -> i64 {
    use objc2_app_kit::NSAlert;
    use objc2_foundation::NSString;
    let alert = NSAlert::new(objc2::MainThreadMarker::new().expect("main thread"));
    alert.setMessageText(&NSString::from_str("退出 Super Toolbox？"));
    alert.setInformativeText(&NSString::from_str(
        "退出将停止 MCP 和局域网共享服务。选择后台运行可将窗口收起到状态栏。",
    ));
    alert.addButtonWithTitle(&NSString::from_str("后台运行"));
    alert
        .addButtonWithTitle(&NSString::from_str("取消"))
        .setKeyEquivalent(&NSString::from_str("\u{1b}"));
    alert.addButtonWithTitle(&NSString::from_str("退出 App"));
    alert.runModal() as i64
}

pub fn event<R: Runtime>(app: &AppHandle<R>, event: tauri::RunEvent) {
    match event {
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if !EXITING.load(Ordering::Relaxed) && label == current(app) => {
            api.prevent_close();
            hide(app);
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => restore(app),
        #[cfg(target_os = "macos")]
        tauri::RunEvent::ExitRequested { api, .. } if !EXITING.load(Ordering::Relaxed) => {
            // CEF sends the same exit code for Cmd-Q and app.exit(0).
            match confirm_exit() {
                1002 => EXITING.store(true, Ordering::Relaxed),
                1000 => {
                    api.prevent_exit();
                    hide(app);
                }
                _ => api.prevent_exit(),
            }
        }
        _ => {}
    }
}

// An alpha-only toolbox template lets macOS choose the menu bar tint.
#[cfg(target_os = "macos")]
fn template() -> tauri::image::Image<'static> {
    let rows: [u16; 16] = [
        0, 0x07e0, 0x0ff0, 0x0c30, 0x7ffe, 0xffff, 0xffff, 0xfe7f, 0x0180, 0xfe7f, 0xffff, 0xffff,
        0xffff, 0x7ffe, 0, 0,
    ];
    let mut pixels = Vec::with_capacity(32 * 32 * 4);
    for y in 0..32 {
        for x in 0..32 {
            let alpha = if rows[y / 2] & (1 << (x / 2)) != 0 {
                255
            } else {
                0
            };
            pixels.extend_from_slice(&[0, 0, 0, alpha]);
        }
    }
    tauri::image::Image::new_owned(pixels, 32, 32)
}

fn report_error<R: Runtime>(app: &AppHandle<R>, reason: &str) {
    eprintln!("Super Toolbox: {reason}");
    restore(app);
    if let Some(window) = app.get_webview_window(&current(app)) {
        let _ = window.eval("window.alert('无法保存菜单设置，请检查当前账号及系统权限后重试。')");
    }
}

pub fn install<R: Runtime>(
    app: &AppHandle<R>,
    local: Option<McpTray>,
) -> Result<(), Box<dyn std::error::Error>> {
    let open = MenuItem::with_id(app, "tray-open", "启动界面", true, None::<&str>)?;
    let capture = MenuItem::with_id(app, "tray-capture", "截图", true, None::<&str>)?;
    let mcp = CheckMenuItem::with_id(app, "tray-mcp", "启用 MCP", false, false, None::<&str>)?;
    let startup = CheckMenuItem::with_id(
        app,
        "tray-login",
        "开机启动",
        true,
        autostart::enabled().unwrap_or(false),
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "tray-quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &capture,
            &PredefinedMenuItem::separator(app)?,
            &mcp,
            &startup,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let builder = TrayIconBuilder::with_id("node-tools")
        .menu(&menu)
        .tooltip("Super Toolbox")
        .show_menu_on_left_click(true);
    #[cfg(target_os = "macos")]
    let builder = builder.icon_templated(template());
    #[cfg(windows)]
    let builder = builder.icon(app.default_window_icon().ok_or("missing App icon")?.clone());
    let target = local.clone();
    let toggle = mcp.clone();
    builder
        .on_menu_event(move |app, e| match e.id.as_ref() {
            "tray-open" => restore(app),
            "tray-capture" => (app.state::<crate::capture::Trigger>().0)(),
            "tray-quit" => {
                EXITING.store(true, Ordering::Relaxed);
                app.exit(0);
            }
            "tray-mcp" => {
                if let Some(tray) = &target {
                    if let Ok(value) = toggle.is_checked() {
                        if let Err(e) = tray.set_enabled(value) {
                            let _ = toggle.set_checked(tray.enabled());
                            report_error(app, &e);
                        }
                    }
                }
            }
            "tray-login" => {
                if let Ok(value) = startup.is_checked() {
                    if let Err(e) = autostart::set(value) {
                        let _ = startup.set_checked(!value);
                        report_error(app, &e);
                    }
                }
            }
            _ => {}
        })
        .build(app)?;
    if let Some(tray) = local {
        let handle = app.clone();
        let mut changes = node_tools_server::subscribe_mcp_changes();
        let mut identity = tray.subscribe_identity();
        tauri::async_runtime::spawn(async move {
            loop {
                let allowed = tray.can_manage().await;
                let _ = mcp.set_enabled(allowed);
                let _ = mcp.set_checked(tray.enabled());
                tokio::select! {
                    _ = identity.changed() => {}
                    _ = changes.changed() => {
                        if let Some(window) = handle.get_webview_window("main") {
                            let _ = window.eval("window.dispatchEvent(new Event('node-tools-mcp-changed'))");
                        }
                    }
                }
            }
        });
    }
    Ok(())
}
