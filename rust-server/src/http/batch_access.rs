use super::{ConnectInfo, Request, SocketAddr, Workspace};

/// Batch jobs can write arbitrary output directories, so a valid login alone
/// cannot authorize them. Check both ends even for allowlisted CORS origins.
pub(super) fn allowed(req: &Request, desktop: bool) -> bool {
    let path = req.uri().path();
    let child = req.extensions().get::<Workspace>().is_some();
    // Root also uses the directory picker for Git and LAN share configuration.
    if !(path.starts_with("/batchDownload/")
        || path.starts_with("/imageTools/")
        || child && path == "/localFiles/fs/browse")
    {
        return true;
    }
    if desktop {
        return !child && super::debug_mcp::direct(req, true);
    }
    direct_web(req)
}

pub(super) fn direct_web(req: &Request) -> bool {
    let headers = req.headers();
    let local = |name: &str| matches!(name, "127.0.0.1" | "[::1]" | "localhost");
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .is_some_and(|peer| peer.0.ip().to_canonical().is_loopback())
        && headers
            .get("host")
            .and_then(|v| v.to_str().ok()?.parse::<axum::http::uri::Authority>().ok())
            .is_some_and(|host| local(host.host()))
        && !headers.keys().any(|k| {
            k.as_str().starts_with("x-forwarded-")
                || matches!(
                    k.as_str(),
                    "forwarded" | "x-real-ip" | "x-super-toolbox-service"
                )
        })
        && ["origin", "referer"].iter().all(|key| {
            headers.get_all(*key).iter().all(|v| {
                v.to_str()
                    .ok()
                    .and_then(|s| reqwest::Url::parse(s).ok())
                    .is_some_and(|u| {
                        matches!(u.scheme(), "http" | "https") && u.host_str().is_some_and(local)
                    })
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_checks_host_peer_page_and_proxy() {
        for path in [
            "/batchDownload/jobs",
            "/imageTools/batches",
            "/imageTools/colors/preview",
        ] {
            let make = |host: &str, ip: &str| {
                Request::post(path)
                    .header("host", host)
                    .extension(ConnectInfo(ip.parse::<SocketAddr>().unwrap()))
                    .body(axum::body::Body::empty())
                    .unwrap()
            };
            let peer = "127.0.0.1:1234";
            let mut req = make("localhost:8123", peer);
            assert!(allowed(&req, false));
            assert!(!allowed(&make("localhost:8123", "192.0.2.10:1234"), false));
            assert!(!allowed(&make("example.org", peer), false));
            for key in [
                "origin",
                "referer",
                "forwarded",
                "x-forwarded-for",
                "x-real-ip",
            ] {
                req.headers_mut()
                    .insert(key, "https://example.org".parse().unwrap());
                assert!(!allowed(&req, false));
                req.headers_mut().remove(key);
            }
            req.headers_mut()
                .insert("origin", "http://127.0.0.1:5173".parse().unwrap());
            assert!(allowed(&req, false));
        }
    }
}
