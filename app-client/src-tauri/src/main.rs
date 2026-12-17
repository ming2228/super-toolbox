#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod listener;

use node_tools_server::Desktop;
use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder};

fn remote(value: &str) -> Result<Url, Box<dyn std::error::Error>> {
    let url = Url::parse(value)?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && local))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("NODE_TOOLS_REMOTE must be an HTTPS origin or localhost HTTP origin".into());
    }
    Ok(url)
}

#[tauri_runtime_cef::cef_entry_point]
fn main() {
    let mut runtime = tauri_runtime_cef::Cef::default();
    if let Some(dir) = std::env::var_os("NODE_TOOLS_CEF_CACHE") {
        let dir = std::path::PathBuf::from(dir);
        if dir.is_absolute() {
            runtime = runtime.root_cache_path(dir);
        }
    }
    tauri::Builder::default()
        .runtime(runtime)
        .setup(|app| {
            let mut init = String::new();
            let url = if let Some(value) = std::env::var_os("NODE_TOOLS_REMOTE") {
                remote(&value.to_string_lossy())?
            } else {
                let socket = listener::bind(listener::PREFERRED_PORT)?;
                socket.set_nonblocking(true)?;
                let address = socket.local_addr()?;
                if address.port() != listener::PREFERRED_PORT {
                    eprintln!(
                        "Node Tools port {} is in use. Listening on http://{address}",
                        listener::PREFERRED_PORT
                    );
                }
                let host = address.to_string();
                let url = Url::parse(&format!("http://{host}/"))?;
                let token = uuid::Uuid::new_v4().to_string();
                let media = uuid::Uuid::new_v4().to_string();
                init = format!(
                    r#"if(location.origin === "http://{host}") {{
                Object.defineProperties(window, {{
                    nodeToolsDesktop: {{value:true}}, nodeToolsMedia: {{value:"{media}"}}, nodeToolsSession: {{value:"{token}"}}
                }});
            }}"#
                );
                let web = app.path().resource_dir()?.join("web");
                let data = std::env::var_os("NODE_TOOLS_DATA")
                    .map(std::path::PathBuf::from)
                    .unwrap_or(app.path().app_data_dir()?.join("data"));
                tauri::async_runtime::block_on(async move {
                    let listener = tokio::net::TcpListener::from_std(socket)?;
                    let router =
                        node_tools_server::router(web, data, Some(Desktop { host, token, media }))?;
                    tokio::spawn(async move {
                        if let Err(e) = axum::serve(listener, router).await {
                            eprintln!("Local server failed: {e}")
                        }
                    });
                    Ok::<_, Box<dyn std::error::Error>>(())
                })?;
                url
            };
            let origin = url.origin();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Node Tools")
                .inner_size(1440., 950.)
                .on_navigation(move |next| next.origin() == origin)
                .initialization_script(init)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Node Tools startup failed");
}
