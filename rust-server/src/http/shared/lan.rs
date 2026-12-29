use super::*;
use crate::accounts::Service;
use crate::storage::Storage;
use axum::http::StatusCode;
use axum::{
    extract::{DefaultBodyLimit, Query, State as AppState},
    routing::any,
    Router,
};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use tower_http::services::{ServeDir, ServeFile};

// A VPN can own the default route without being the Wi-Fi/Ethernet interface.
pub(in crate::http) fn addresses() -> Vec<Ipv4Addr> {
    interface_addresses(false)
        .into_iter()
        .filter_map(|ip| match ip {
            IpAddr::V4(ip) => Some(ip),
            IpAddr::V6(_) => None,
        })
        .collect()
}

fn interface_addresses(ipv6: bool) -> Vec<IpAddr> {
    let mut found = Vec::new();
    #[cfg(unix)]
    {
        let family = if ipv6 { libc::AF_INET6 } else { libc::AF_INET };
        let mut head = std::ptr::null_mut();
        // SAFETY: getifaddrs owns the linked list until freeifaddrs below. Only
        // read non-null addresses of the requested family and copy before freeing.
        unsafe {
            if libc::getifaddrs(&mut head) == 0 {
                let mut cursor = head;
                while let Some(entry) = cursor.as_ref() {
                    cursor = entry.ifa_next;
                    if entry.ifa_flags & libc::IFF_UP as u32 == 0
                        || entry.ifa_flags & (libc::IFF_LOOPBACK | libc::IFF_POINTOPOINT) as u32
                            != 0
                        || entry.ifa_addr.is_null()
                        || (*entry.ifa_addr).sa_family as i32 != family
                    {
                        continue;
                    }
                    let ip = if ipv6 {
                        let a = entry.ifa_addr.cast::<libc::sockaddr_in6>().read_unaligned();
                        IpAddr::from(a.sin6_addr.s6_addr)
                    } else {
                        let a = entry.ifa_addr.cast::<libc::sockaddr_in>().read_unaligned();
                        IpAddr::from(a.sin_addr.s_addr.to_ne_bytes())
                    };
                    if private_ip(ip) {
                        found.push(ip)
                    }
                }
                libc::freeifaddrs(head);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let (bind, target) = if ipv6 {
            ("[::]:0", "[2001:db8::1]:9")
        } else {
            ("0.0.0.0:0", "192.0.2.1:9")
        };
        if let Ok(addr) = std::net::UdpSocket::bind(bind).and_then(|socket| {
            socket.connect(target)?;
            socket.local_addr()
        }) {
            if private_ip(addr.ip()) {
                found.push(addr.ip())
            }
        }
    }
    found.sort_unstable();
    found.dedup();
    found
}

fn sharing(v: &Value) -> bool {
    v["localFiles"]["inbox"]["enabled"] == true
        || v["localFiles"]["projects"]
            .as_array()
            .is_some_and(|ps| ps.iter().any(|p| p["enabled"] == true))
}

pub(in crate::http) fn mcp_enabled(state: &State) -> bool {
    state
        .load()
        .is_ok_and(|v| v["localFiles"]["mcpLanEnabled"] == true)
}

fn private_ip(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => ip.is_private(),
        IpAddr::V6(ip) => ip.is_unique_local(),
    }
}

pub(in crate::http) fn allows_mcp(state: &State, req: &Request) -> bool {
    // Only the transport peer is trusted, never a client-supplied forwarding header.
    let Some(ConnectInfo(peer)) = req.extensions().get::<ConnectInfo<SocketAddr>>() else {
        return false;
    };
    let ip = peer.ip().to_canonical();
    ip.is_loopback() || (private_ip(ip) && mcp_enabled(state))
}

fn standalone_addresses(listener: SocketAddr) -> Vec<SocketAddr> {
    if private_ip(listener.ip()) {
        vec![listener]
    } else if listener.ip().is_unspecified() {
        interface_addresses(listener.is_ipv6())
            .into_iter()
            .map(|ip| SocketAddr::from((ip, listener.port())))
            .collect()
    } else {
        Vec::new()
    }
}

#[derive(serde::Deserialize)]
#[serde(untagged, deny_unknown_fields, rename_all_fields = "camelCase")]
enum Change {
    Service { service_enabled: bool },
    Lan { enabled: bool },
}

pub(in crate::http) async fn settings(
    state: &State,
    store: &Storage,
    req: Request,
) -> Res<Response> {
    let listener = req.extensions().get::<SocketAddr>().copied();
    let mut headers = Fields::new();
    for name in ["cookie", "host", "sec-fetch-site"] {
        if let Some(value) = req.headers().get(name) {
            headers.insert(name.to_owned(), value.to_str().map_err(err)?.to_owned());
        }
    }
    let change = match req.method().as_str() {
        "GET" => None,
        "PUT" => {
            if !req
                .headers()
                .get("x-super-toolbox-mcp-settings")
                .is_some_and(|v| v == "1")
            {
                return Ok(crate::error(403, "缺少 MCP 设置请求头").into_response());
            }
            let Json(body) = Json::<Change>::from_request(req, &()).await.map_err(err)?;
            Some(body)
        }
        _ => return Err("方法无效".into()),
    };
    // Apply the same authorization checks as the MCP settings page.
    let packet = store
        .call(json!({"path":"mcpSettings/","method":"GET","headers":headers,"query":{},"body":{}}))
        .await?;
    if packet["response"]["success"] != true {
        return Ok(crate::error(
            403,
            packet["response"]["message"]
                .as_str()
                .unwrap_or("无法访问 MCP 设置"),
        )
        .into_response());
    }
    match change {
        Some(Change::Service { service_enabled }) => {
            crate::set_mcp_enabled(&state.dir, service_enabled)?
        }
        Some(Change::Lan { enabled }) => {
            state.update(|config| {
                config["mcpLanEnabled"] = json!(enabled);
                Ok(Value::Null)
            })?;
        }
        None => {}
    }
    let service_enabled = crate::mcp_enabled(&state.dir)?;
    let enabled = state.load()?["localFiles"]["mcpLanEnabled"] == true;
    let mut addresses = Vec::new();
    if enabled && service_enabled {
        let bound = match listener {
            Some(addr) => standalone_addresses(addr),
            None => state.bound.lock().map_err(err)?.clone(),
        };
        addresses.extend(bound.iter().map(|a| format!("http://{a}/mcp")));
        addresses.sort();
    }
    let mut response =
        ok(json!({"serviceEnabled":service_enabled,"enabled":enabled,"addresses":addresses}));
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    Ok(response)
}

async fn guest(
    AppState(state): AppState<State>,
    Query(query): Query<Fields>,
    req: Request,
) -> Response {
    handle(state, false, query, req)
        .await
        .unwrap_or_else(|e| crate::error(400, &e).into_response())
}

fn public_routes(
    state: State,
    store: Storage,
    web: &Path,
    addr: SocketAddr,
    accounts: Service,
) -> Router {
    let access = state.clone();
    let index = ServeFile::new(web.join("index.html"));
    Router::new()
        .route("/localFiles/{*path}", any(guest))
        .layer(DefaultBodyLimit::max(128 * 1024 * 1024))
        .route_service("/share/{*path}", index.clone())
        .route_service("/lan-upload", index.clone())
        .route_service("/lan-receive", index)
        .nest_service("/bundled", ServeDir::new(web.join("bundled")))
        .route_service("/favicon.svg", ServeFile::new(web.join("favicon.svg")))
        .route(
            "/mcp",
            axum::routing::post(
                move |AppState(state): AppState<State>, req: Request| async move {
                    crate::http::mcp(store, req, &state, true, false, accounts).await
                },
            )
            .layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .layer(axum::middleware::from_fn(
            move |req: Request, next: axum::middleware::Next| {
                let access = access.clone();
                async move {
                    let private = req
                    .extensions()
                    .get::<ConnectInfo<SocketAddr>>()
                    .is_some_and(
                        |peer| matches!(peer.0.ip(),std::net::IpAddr::V4(ip) if ip.is_private()),
                    );
                    if !private
                        || !req
                            .headers()
                            .get("host")
                            .is_some_and(|v| v == addr.to_string().as_str())
                    {
                        return axum::http::StatusCode::FORBIDDEN.into_response();
                    }
                    if req.uri().path() == "/mcp" {
                        if !access.mcp_enabled()
                            || !mcp_enabled(&access)
                            || req
                                .headers()
                                .get_all("origin")
                                .iter()
                                .any(|v| v != format!("http://{addr}").as_str())
                            || req
                                .headers()
                                .get("sec-fetch-site")
                                .is_some_and(|v| v != "same-origin" && v != "none")
                        {
                            return StatusCode::FORBIDDEN.into_response();
                        }
                    } else if !access.load().is_ok_and(|v| sharing(&v)) {
                        return StatusCode::NOT_FOUND.into_response();
                    }
                    next.run(req).await
                }
            },
        ))
        .with_state(state)
}

pub(in crate::http) fn watch(
    state: State,
    store: Storage,
    web: PathBuf,
    port: u16,
    accounts: Service,
) {
    tokio::spawn(async move {
        let mut changes = crate::subscribe_mcp_changes();
        let mut active: HashMap<SocketAddr, tokio::task::JoinHandle<()>> = HashMap::new();
        loop {
            let wanted = if state.load().is_ok_and(|v| {
                sharing(&v) || (v["localFiles"]["mcpLanEnabled"] == true && state.mcp_enabled())
            }) {
                addresses()
            } else {
                vec![]
            };
            active.retain(|a, t| {
                if t.is_finished() || !wanted.iter().any(|ip| a.ip() == *ip) {
                    t.abort();
                    false
                } else {
                    true
                }
            });
            for ip in wanted {
                let addr = SocketAddr::from((ip, port));
                if active.contains_key(&addr) {
                    continue;
                }
                match tokio::net::TcpListener::bind(addr).await {
                    Ok(listener) => {
                        let app = public_routes(
                            state.clone(),
                            store.clone(),
                            &web,
                            addr,
                            accounts.clone(),
                        );
                        active.insert(
                            addr,
                            tokio::spawn(async move {
                                if let Err(e) = axum::serve(
                                    listener,
                                    app.into_make_service_with_connect_info::<SocketAddr>(),
                                )
                                .await
                                {
                                    eprintln!("LAN: {e}")
                                }
                            }),
                        );
                    }
                    Err(e) => eprintln!("LAN bind: {e}"),
                }
            }
            if let Ok(mut bound) = state.bound.lock() {
                *bound = active.keys().copied().collect();
            }
            tokio::select! {
                _=state.changed.notified()=>{},
                _=changes.changed()=>{},
                _=tokio::time::sleep(std::time::Duration::from_secs(15))=>{}
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use tower::ServiceExt;

    const HOST: &str = "192.168.1.10:47863";

    fn request(path: &str, host: &str, peer: &str) -> Request {
        Request::post(path)
            .header("host", host)
            .header("content-type", "application/json")
            .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
            .body(Body::from("{}"))
            .unwrap()
    }

    #[test]
    fn standalone_mcp_uses_socket_peer_and_live_lan_switch() {
        let dir = tempfile::tempdir().unwrap();
        let state = State::new(dir.path().into());
        let allows = |peer| allows_mcp(&state, &request("/mcp", HOST, peer));
        for peer in ["127.0.0.1:1234", "[::1]:1234", "[::ffff:127.0.0.1]:1234"] {
            assert!(allows(peer));
        }
        let peers = [
            "192.168.1.20:1234",
            "[::ffff:10.0.0.1]:1234",
            "[fd00::1]:1234",
        ];
        assert!(peers.into_iter().all(|peer| !allows(peer)));
        state
            .update(|v| {
                v["mcpLanEnabled"] = json!(true);
                Ok(Value::Null)
            })
            .unwrap();
        assert!(peers.into_iter().all(allows));
        assert!(!allows("[2001:db8::1]:1234"));
        let mut foreign = request("/mcp", HOST, "203.0.113.1:1234");
        foreign
            .headers_mut()
            .insert("x-forwarded-for", "127.0.0.1".parse().unwrap());
        assert!(!allows_mcp(&state, &foreign));
        foreign.extensions_mut().remove::<ConnectInfo<SocketAddr>>();
        assert!(!allows_mcp(&state, &foreign));
    }

    #[tokio::test]
    async fn standalone_settings_report_only_bound_lan_addresses() {
        let dir = tempfile::tempdir().unwrap();
        let state = State::new(dir.path().into());
        let (_, key) =
            crate::accounts::Accounts::open(dir.path(), true, || unreachable!()).unwrap();
        let store = Storage::start(dir.path().into(), false, Some(key)).unwrap();
        for (listener, req, expected) in [
            (
                HOST,
                Request::put("/mcpSettings/lan"),
                json!([format!("http://{HOST}/mcp")]),
            ),
            (
                "[fd00::1]:47864",
                Request::get("/mcpSettings/lan"),
                json!(["http://[fd00::1]:47864/mcp"]),
            ),
            (
                "127.0.0.1:47864",
                Request::get("/mcpSettings/lan"),
                json!([]),
            ),
        ] {
            let req = req
                .extension(listener.parse::<SocketAddr>().unwrap())
                .header("host", HOST)
                .header("content-type", "application/json")
                .header("x-super-toolbox-mcp-settings", "1")
                .body(Body::from(r#"{"enabled":true}"#))
                .unwrap();
            let response = settings(&state, &store, req).await.unwrap();
            let body: Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap())
                    .unwrap();
            assert_eq!(body["result"]["enabled"], true, "{body}");
            assert_eq!(body["result"]["addresses"], expected);
        }
    }

    #[tokio::test]
    async fn lan_mcp_requires_private_same_origin_and_key_on_every_request() {
        let dir = tempfile::tempdir().unwrap();
        let state = State::new(dir.path().into());
        let store = Storage::open(dir.path().into()).unwrap();
        let accounts = crate::accounts::Accounts::open(dir.path(), true, || unreachable!())
            .unwrap()
            .0;
        let app = public_routes(
            state.clone(),
            store,
            dir.path(),
            HOST.parse().unwrap(),
            accounts,
        );
        let peer = "192.168.1.20:1234";
        let post = || request("/mcp", HOST, peer);
        let status = |req: Request| {
            let router = app.clone();
            async move { router.oneshot(req).await.unwrap().status() }
        };
        assert_eq!(status(post()).await, StatusCode::FORBIDDEN);
        state
            .update(|v| {
                v["mcpLanEnabled"] = json!(true);
                Ok(Value::Null)
            })
            .unwrap();
        assert_eq!(status(post()).await, StatusCode::UNAUTHORIZED);
        crate::set_mcp_enabled(dir.path(), false).unwrap();
        assert_eq!(status(post()).await, StatusCode::FORBIDDEN);
        assert!(mcp_enabled(&state));
        crate::set_mcp_enabled(dir.path(), true).unwrap();
        assert_eq!(status(post()).await, StatusCode::UNAUTHORIZED);
        let mut bad_key = post();
        bad_key
            .headers_mut()
            .insert("authorization", "Bearer ntmcp_invalid".parse().unwrap());
        assert_eq!(status(bad_key).await, StatusCode::UNAUTHORIZED);
        let mut foreign = post();
        foreign
            .headers_mut()
            .insert("origin", "http://example.org".parse().unwrap());
        assert_eq!(status(foreign).await, StatusCode::FORBIDDEN);
        assert_eq!(
            status(request("/mcp", "example.org", peer)).await,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            status(request("/mcp", HOST, "203.0.113.1:1234")).await,
            StatusCode::FORBIDDEN
        );
        for path in ["/mcpSettings/lan", "/vault/unlock", "/localFiles/projects"] {
            assert_eq!(
                status(request(path, HOST, peer)).await,
                StatusCode::NOT_FOUND
            );
        }
        state
            .update(|v| {
                v["mcpLanEnabled"] = json!(false);
                v["inbox"]["enabled"] = json!(true);
                Ok(Value::Null)
            })
            .unwrap();
        assert_eq!(status(post()).await, StatusCode::FORBIDDEN);
        // The guest API is reachable again but its admin routes stay protected.
        let response = app
            .clone()
            .oneshot(request("/localFiles/projects", HOST, peer))
            .await
            .unwrap();
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(body["code"], 403);
    }

    #[tokio::test]
    async fn settings_require_header_and_unlocked_vault() {
        let dir = tempfile::tempdir().unwrap();
        let state = State::new(dir.path().into());
        let store = Storage::open(dir.path().into()).unwrap();
        for header in [false, true] {
            let mut req =
                Request::put("/mcpSettings/lan").header("content-type", "application/json");
            if header {
                req = req.header("x-super-toolbox-mcp-settings", "1");
            }
            let response = settings(
                &state,
                &store,
                req.body(Body::from(r#"{"enabled":true}"#)).unwrap(),
            )
            .await
            .unwrap();
            let body: Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap())
                    .unwrap();
            assert_eq!(body["code"], 403);
            assert_eq!(
                body["message"],
                if header {
                    "请先解锁 Vault"
                } else {
                    "缺少 MCP 设置请求头"
                }
            );
            assert!(!mcp_enabled(&state));
        }
    }
}
