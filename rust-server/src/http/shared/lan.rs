use super::*;
use axum::{
    extract::{DefaultBodyLimit, Query, State as AppState},
    routing::any,
    Router,
};
use std::net::{Ipv4Addr, SocketAddr};
use tower_http::services::{ServeDir, ServeFile};

// A VPN can own the default route without being the Wi-Fi/Ethernet interface.
pub(super) fn addresses() -> Vec<Ipv4Addr> {
    let mut found = Vec::new();
    #[cfg(unix)]
    {
        let mut head = std::ptr::null_mut();
        // SAFETY: getifaddrs owns the linked list until freeifaddrs below. Only
        // read non-null IPv4 addresses, copying the four octets before freeing it.
        unsafe {
            if libc::getifaddrs(&mut head) == 0 {
                let mut cursor = head;
                while let Some(entry) = cursor.as_ref() {
                    cursor = entry.ifa_next;
                    if entry.ifa_flags & libc::IFF_UP as u32 == 0
                        || entry.ifa_flags & (libc::IFF_LOOPBACK | libc::IFF_POINTOPOINT) as u32
                            != 0
                        || entry.ifa_addr.is_null()
                        || (*entry.ifa_addr).sa_family as i32 != libc::AF_INET
                    {
                        continue;
                    }
                    let a = entry.ifa_addr.cast::<libc::sockaddr_in>().read_unaligned();
                    let ip = Ipv4Addr::from(a.sin_addr.s_addr.to_ne_bytes());
                    if ip.is_private() {
                        found.push(ip)
                    }
                }
                libc::freeifaddrs(head);
            }
        }
    }
    #[cfg(not(unix))]
    if let Ok(socket) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if socket.connect("192.0.2.1:9").is_ok() {
            if let Ok(SocketAddr::V4(addr)) = socket.local_addr() {
                if addr.ip().is_private() {
                    found.push(*addr.ip())
                }
            }
        }
    }
    found.sort_unstable();
    found.dedup();
    found
}

fn enabled(state: &State) -> bool {
    state.load().is_ok_and(|v| {
        v["localFiles"]["inbox"]["enabled"] == true
            || v["localFiles"]["projects"]
                .as_array()
                .is_some_and(|ps| ps.iter().any(|p| p["enabled"] == true))
    })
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

// The guest listener has no database, vault, shell, or desktop session routes.
fn public_routes(state: State, web: &Path, addr: SocketAddr) -> Router {
    let index = ServeFile::new(web.join("index.html"));
    Router::new()
        .route("/localFiles/{*path}", any(guest))
        .layer(DefaultBodyLimit::max(128 * 1024 * 1024))
        .route_service("/share/{*path}", index.clone())
        .route_service("/lan-upload", index.clone())
        .route_service("/lan-receive", index)
        .nest_service("/bundled", ServeDir::new(web.join("bundled")))
        .route_service("/favicon.svg", ServeFile::new(web.join("favicon.svg")))
        .layer(axum::middleware::from_fn(
            move |req: Request, next: axum::middleware::Next| async move {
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
                next.run(req).await
            },
        ))
        .with_state(state)
}

pub(in crate::http) fn watch(state: State, web: PathBuf, port: u16) {
    tokio::spawn(async move {
        let mut active: HashMap<SocketAddr, tokio::task::JoinHandle<()>> = HashMap::new();
        loop {
            let wanted = if enabled(&state) { addresses() } else { vec![] };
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
                        let app = public_routes(state.clone(), &web, addr);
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
            tokio::select! {
                _=state.changed.notified()=>{},
                _=tokio::time::sleep(std::time::Duration::from_secs(15))=>{}
            }
        }
    });
}
