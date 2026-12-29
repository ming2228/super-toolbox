// The desktop's authenticated WebView listener is never exposed to browsers.
// Each public listener owns only a weak reference back to this controller.
use super::{
    accounts::{Browser, Service},
    error, ok,
};
use axum::{
    extract::{ConnectInfo, FromRequest, Request},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::{net::TcpListener, sync::watch};

#[derive(Clone)]
pub(crate) struct McpHost(pub String);
#[derive(Clone)]
pub(crate) enum Mode {
    App(Weak<Control>),
    Server(bool),
}

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    web_enabled: bool,
    lan_enabled: bool,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields, rename_all_fields = "camelCase")]
enum Change {
    Web { web_enabled: bool },
    Lan { lan_enabled: bool },
}

#[derive(Default)]
struct State {
    prefs: Preferences,
    router: Option<Router>,
    listeners: BTreeMap<SocketAddr, watch::Sender<()>>,
}
pub(crate) struct Control {
    state: Mutex<State>,
    file: PathBuf,
    accounts: Service,
    mcp_host: String,
}
impl Control {
    pub fn new(data: &Path, accounts: Service, mcp_host: String) -> Arc<Self> {
        Arc::new(Self {
            state: Default::default(),
            file: data.join("web-access.json"),
            accounts,
            mcp_host,
        })
    }
    pub fn start(self: &Arc<Self>, router: Router, unsafe_dir: bool) {
        if unsafe_dir {
            return;
        }
        let mut state = self.state.lock().unwrap();
        state.router = Some(router);
        if let Ok(bytes) = std::fs::read(&self.file) {
            if let Ok(prefs) = serde_json::from_slice(&bytes) {
                if let Err(e) = self.apply(&mut state, prefs, false) {
                    eprintln!("Web 服务启动失败 {e}");
                }
            }
        }
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(15)).await;
                let Some(control) = weak.upgrade() else { break };
                let Ok(mut state) = control.state.lock() else {
                    break;
                };
                let prefs = state.prefs;
                if prefs.web_enabled && prefs.lan_enabled {
                    let _ = control.apply(&mut state, prefs, false);
                }
            }
        });
    }
    fn apply(&self, state: &mut State, prefs: Preferences, save: bool) -> Result<(), String> {
        let app = state
            .router
            .as_ref()
            .ok_or("数据目录不能位于静态资源目录内")?;
        let mut pending = Vec::new();
        let mut wanted = Vec::new();
        if prefs.web_enabled {
            let local = if let Some(addr) = state.listeners.keys().find(|a| a.ip().is_loopback()) {
                *addr
            } else {
                let port = if option_env!("SUPER_TOOLBOX_DEBUG_BUILD").is_some() { 47875 } else { 47865 };
                let socket = bind(Ipv4Addr::LOCALHOST, port)
                    .or_else(|_| bind(Ipv4Addr::LOCALHOST, 0))
                    .map_err(|e| e.to_string())?;
                let addr = socket.local_addr().map_err(|e| e.to_string())?;
                pending.push((addr, socket));
                addr
            };
            wanted.push(local);
            if prefs.lan_enabled {
                for ip in crate::http::private_addresses() {
                    let addr = SocketAddr::from((ip, local.port()));
                    wanted.push(addr);
                    if !state.listeners.contains_key(&addr) {
                        match bind(ip, local.port()) {
                            Ok(socket) => pending.push((addr, socket)),
                            Err(e) if save => return Err(format!("无法监听 {addr}，{e}")),
                            Err(_) => continue,
                        }
                    }
                }
            }
        }
        if save {
            let mut tmp = tempfile::NamedTempFile::new_in(self.file.parent().unwrap())
                .map_err(|e| e.to_string())?;
            serde_json::to_writer(&mut tmp, &prefs).map_err(|e| e.to_string())?;
            tmp.persist(&self.file).map_err(|e| e.to_string())?;
        }
        state.prefs = prefs;
        // Dropping the sender stops accepting and invalidates old keep-alive connections.
        state.listeners.retain(|addr, _| wanted.contains(addr));
        for (addr, socket) in pending {
            let (tx, mut stop) = watch::channel(());
            state.listeners.insert(addr, tx);
            let alive = stop.clone();
            let mcp = McpHost(self.mcp_host.clone());
            let app =
                app.clone()
                    .layer(middleware::from_fn(move |mut req: Request, next: Next| {
                        let valid = alive.has_changed().is_ok() && allowed(&req, addr);
                        req.extensions_mut().insert(Browser(alive.clone()));
                        req.extensions_mut().insert(mcp.clone());
                        async move {
                            if !valid {
                                return axum::http::StatusCode::FORBIDDEN.into_response();
                            }
                            next.run(req).await
                        }
                    }));
            tokio::spawn(async move {
                let result = axum::serve(
                    socket,
                    app.into_make_service_with_connect_info::<SocketAddr>(),
                )
                .with_graceful_shutdown(async move {
                    let _ = stop.changed().await;
                })
                .await;
                if let Err(e) = result {
                    eprintln!("Web 服务 {addr} {e}");
                }
            });
        }
        Ok(())
    }

    fn status(&self) -> Result<Value, String> {
        let state = self.state.lock().map_err(|_| "无法读取 Web 配置")?;
        let mut addresses = state.listeners.keys().collect::<Vec<_>>();
        addresses.sort_by_key(|a| !a.ip().is_loopback());
        let urls: Vec<_> = addresses.iter().map(|a| format!("http://{a}")).collect();
        Ok(
            json!({"desktop":true,"webEnabled":state.prefs.web_enabled,"lanEnabled":state.prefs.lan_enabled,"addresses":urls}),
        )
    }

    async fn update(&self, req: Request) -> Result<(), String> {
        if !req
            .headers()
            .get("x-super-toolbox-server-settings")
            .is_some_and(|v| v == "1")
        {
            return Err("缺少设置请求头".into());
        }
        let browser = req.extensions().get::<Browser>().is_some();
        let token = req
            .headers()
            .get("x-super-toolbox-account")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let Json(change) = Json::<Change>::from_request(req, &())
            .await
            .map_err(|_| "无效的 Web 设置")?;
        let mut accounts = self.accounts.write().await;
        if !accounts.is_root_session(&token, browser) {
            return Err("仅 root 可管理服务端设置".into());
        }
        let mut state = self.state.lock().map_err(|_| "无法保存 Web 配置")?;
        let mut prefs = state.prefs;
        match change {
            Change::Web { web_enabled } => prefs.web_enabled = web_enabled,
            Change::Lan { lan_enabled } => {
                if !prefs.web_enabled {
                    return Err("请先启用 Web 端".into());
                }
                prefs.lan_enabled = lan_enabled;
            }
        }
        self.apply(&mut state, prefs, true)?;
        if !prefs.web_enabled {
            accounts.clear_browser_sessions()?;
        }
        Ok(())
    }
}

fn bind(ip: Ipv4Addr, port: u16) -> std::io::Result<TcpListener> {
    let socket = std::net::TcpListener::bind((ip, port))?;
    socket.set_nonblocking(true)?;
    TcpListener::from_std(socket)
}
fn allowed(req: &Request, addr: SocketAddr) -> bool {
    let Some(ConnectInfo(peer)) = req.extensions().get::<ConnectInfo<SocketAddr>>() else {
        return false;
    };
    let std::net::IpAddr::V4(ip) = peer.ip() else {
        return false;
    };
    if !(if addr.ip().is_loopback() {
        ip.is_loopback()
    } else {
        ip.is_private()
    }) {
        return false;
    }
    let Some(host) = req.headers().get("host") else {
        return false;
    };
    if host != addr.to_string().as_str()
        && !(addr.ip().is_loopback() && host == format!("localhost:{}", addr.port()).as_str())
    {
        return false;
    }
    let path = req.uri().path();
    path != "/mcp"
        && (!path.starts_with("/localFiles/") || path == "/localFiles/fs/browse")
        && path != "/appDownloads"
        && !path.starts_with("/appDownloads/")
}

pub(crate) async fn settings(Extension(mode): Extension<Mode>, req: Request) -> Response {
    let result = match mode {
        Mode::Server(enabled) => {
            if req.method() != "GET" {
                return error(403, "独立服务请通过 config.toml 配置 Web 端").into_response();
            }
            let addresses: Vec<_> = req
                .headers()
                .get("host")
                .and_then(|v| v.to_str().ok())
                .filter(|_| enabled)
                .map(|host| format!("http://{host}"))
                .into_iter()
                .collect();
            Ok(
                json!({"desktop":false,"webEnabled":enabled,"lanEnabled":false,"addresses":addresses}),
            )
        }
        Mode::App(weak) => {
            let Some(control) = weak.upgrade() else {
                return error(503, "本地服务已关闭").into_response();
            };
            if req.method() == "PUT" {
                if let Err(e) = control.update(req).await {
                    return error(400, &e).into_response();
                }
            }
            control.status()
        }
    };
    let mut res = match result {
        Ok(v) => ok(v),
        Err(e) => error(500, &e),
    }
    .into_response();
    res.headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    res
}
