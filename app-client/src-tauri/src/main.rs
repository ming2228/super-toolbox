#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[cfg(any(target_os = "macos", windows))]
mod autostart;
#[cfg(any(target_os = "macos", windows))]
mod capture;
#[cfg(any(target_os = "macos", windows))]
mod capture_native;
#[cfg(windows)]
mod instance;
mod listener;
mod upgrade;
#[cfg(any(target_os = "macos", windows))]
mod tray;

use super_toolbox_server::Desktop;
use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder};

// The packaged Debug channel also uses Cargo's optimized release profile.
const DEBUG_CHANNEL: bool = option_env!("SUPER_TOOLBOX_DEBUG_BUILD").is_some();
const APP_NAME: &str = if DEBUG_CHANNEL {
    "Super Toolbox Debug"
} else {
    "Super Toolbox"
};
const DISPLAY_VERSION: &str = match option_env!("SUPER_TOOLBOX_DISPLAY_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

#[tauri_runtime_cef::cef_entry_point]
fn main() {
    super_toolbox_server::run_script_worker_if_requested();
    if super_toolbox_server::run_if_guardian() {
        return;
    }
    let background = cfg!(any(target_os = "macos", windows))
        && std::env::args_os().any(|arg| arg == "--background");
    #[cfg(windows)]
    let Some(instance) = instance::acquire(background).expect("Super Toolbox instance check failed") else {
        return;
    };
    if let Err(error) = upgrade::prepare() {
        upgrade::report(&error);
        return;
    }
    let mut runtime = tauri_runtime_cef::Cef::default();
    if let Some(dir) = super_toolbox_server::config_env::var_os("CEF_CACHE") {
        let dir = std::path::PathBuf::from(dir);
        if dir.is_absolute() {
            runtime = runtime.root_cache_path(dir);
        }
    }
    tauri::Builder::default()
        .runtime(runtime)
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            if background {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            #[cfg(any(target_os = "macos", windows))]
            let local_tray;
            let init;
            let url = {
                let socket = listener::bind(listener::PREFERRED_PORT)?;
                socket.set_nonblocking(true)?;
                let address = socket.local_addr()?;
                if address.port() != listener::PREFERRED_PORT {
                    eprintln!(
                        "{APP_NAME} port {} is in use. Listening on http://{address}",
                        listener::PREFERRED_PORT
                    );
                }
                if DEBUG_CHANNEL {
                    eprintln!("{APP_NAME} {DISPLAY_VERSION} listening on http://{address} (background={background})");
                }
                let host = address.to_string();
                let web = app.path().resource_dir()?.join("web");
                let build = std::fs::read_to_string(web.join("web-build.txt"))?;
                let mut url = Url::parse(&format!("http://{host}/"))?;
                url.query_pairs_mut().append_pair("build", &format!("{DISPLAY_VERSION}-{}", build.trim()));
                let token = uuid::Uuid::new_v4().to_string();
                let media = uuid::Uuid::new_v4().to_string();
                init = format!(
                    r#"if(location.origin === "http://{host}") {{
                Object.defineProperties(window, {{
                    superToolboxDesktop: {{value:true}}, superToolboxMedia: {{value:"{media}"}}, superToolboxSession: {{value:"{token}"}},
                    nodeToolsDesktop: {{value:true}}, nodeToolsMedia: {{value:"{media}"}}, nodeToolsSession: {{value:"{token}"}}
                }});
            }}"#
                );
                let data = super_toolbox_server::config_env::var_os("DATA")
                    .map(std::path::PathBuf::from)
                    .unwrap_or(app.path().app_data_dir()?.join("data"));
                if let Some(origin)=super_toolbox_server::config_env::var_os("REMOTE"){
                    let id=super_toolbox_server::bootstrap_service_connection(&data,&origin.to_string_lossy())?;
                    url.query_pairs_mut().append_pair("service",&id);
                }
                let download_dir = app.path().download_dir().ok();
                #[cfg(any(target_os = "macos", windows))]
                let desktop = {
                    let handle = app.handle().clone();
                    capture::setup(&handle, data.clone(), host.clone(), token.clone());
                    handle
                };
                let _tray = tauri::async_runtime::block_on(async move {
                    let listener = tokio::net::TcpListener::from_std(socket)?;
                    let (router, tray) =
                        super_toolbox_server::router_with_tray(web, data, Desktop { host, token, media, download_dir })
                            .inspect_err(|error| {
                                #[cfg(target_os = "macos")]
                                {
                                    use objc2_app_kit::NSAlert;
                                    use objc2_foundation::NSString;
                                    if let Some(main) = objc2::MainThreadMarker::new() {
                                        let alert = NSAlert::new(main);
                                        alert.setMessageText(&NSString::from_str(&format!("无法启动 {APP_NAME} 本地服务")));
                                        alert.setInformativeText(&NSString::from_str(&format!("{error}\n请检查系统钥匙串、数据目录和剩余空间。请保留原数据及备份。")));
                                        alert.runModal();
                                    }
                                }
                                #[cfg(not(target_os = "macos"))]
                                eprintln!("无法启动本地服务：{error}");
                            })?;
                    #[cfg(any(target_os = "macos", windows))]
                    let router = capture::routes(router, desktop);
                    tokio::spawn(async move {
                        if let Err(e) = axum::serve(listener, router).await {
                            eprintln!("Local server failed: {e}")
                        }
                    });
                    Ok::<_, Box<dyn std::error::Error>>(tray)
                })?;
                #[cfg(any(target_os = "macos", windows))]
                {
                    local_tray = Some(_tray);
                }
                url
            };
            #[cfg(any(target_os = "macos", windows))]
            let init = format!(
                "{init}\nif(window.superToolboxDesktop) Object.defineProperty(window,'toolboxCapture',{{value:{{mac:{},defaultShortcut:'{}'}}}});\n{}",
                cfg!(target_os = "macos"), capture::DEFAULT_SHORTCUT, include_str!("window-keys.js")
            );
            let create = move |handle: &tauri::AppHandle<_>, label: String, visible: bool| {
                let origin = url.origin();
                #[cfg(any(target_os = "macos", windows))]
                let host = handle.clone();
                let builder = WebviewWindowBuilder::new(handle, label, WebviewUrl::External(url.clone()));
                // Chrome-style CEF can close its last tab before Tauri sees CloseRequested.
                #[cfg(windows)]
                let builder = {
                    use tauri_runtime_cef::{RuntimeStyle, WebviewWindowBuilderCefExt};
                    builder.browser_runtime_style(RuntimeStyle::Alloy)
                };
                builder
                    .visible(visible)
                    .title(APP_NAME)
                    .inner_size(1440., 950.)
                    .on_navigation(move |next| {
                        if next.origin() != origin {
                            return false;
                        }
                        #[cfg(any(target_os = "macos", windows))]
                        if next.path() == "/__desktop/hide-main" {
                            tray::hide(&host);
                            return false;
                        }
                        true
                    })
                    .initialization_script(init.clone())
                    .build()
                    .map(|_| ())
            };
            create(app.handle(), "main".into(), !background)?;
            #[cfg(any(target_os = "macos", windows))]
            app.manage(tray::MainWindow::new(create));
            #[cfg(any(target_os = "macos", windows))]
            tray::install(app.handle(), local_tray)?;
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                instance.listen(move || tray::restore(&handle))?;
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Super Toolbox startup failed")
        .run(|_app, _event| {
            if matches!(&_event, tauri::RunEvent::Exit) {
                super_toolbox_server::stop_project_runners();
            }
            #[cfg(any(target_os = "macos", windows))]
            tray::event(_app, _event)
        });
}
