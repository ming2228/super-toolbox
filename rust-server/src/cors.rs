use axum::{
    extract::{MatchedPath, Request, State},
    http::{header::*, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    Router,
};
use std::sync::Arc;

#[derive(Clone)]
pub(super) struct Origins(Arc<[HeaderValue]>);

#[derive(Clone)]
pub(super) struct Allowed;

impl Origins {
    pub(super) fn parse(values: Vec<String>) -> Result<Self, &'static str> {
        const INVALID: &str =
            "server.web_origins 仅支持完整 HTTP(S) 来源，例如 https://web.example.com";
        let mut origins = Vec::new();
        for value in values {
            let url = reqwest::Url::parse(&value).map_err(|_| INVALID)?;
            let origin = url.origin().ascii_serialization();
            if !matches!(url.scheme(), "http" | "https")
                || value.contains('*')
                || url.port() == Some(0)
                || value.strip_suffix('/').unwrap_or(&value) != origin
            {
                return Err(INVALID);
            }
            origins.push(origin.parse().map_err(|_| INVALID)?);
        }
        Ok(Self(origins.into()))
    }

    pub(super) fn apply(self, app: Router) -> Router {
        if self.0.is_empty() {
            return app;
        }
        app.layer(middleware::from_fn_with_state(self, cors))
    }
}

const METHODS: &str = "GET, HEAD, POST, PUT, PATCH, DELETE";
const HEADERS: &str = "content-type, range, x-node-tools-account, x-node-tools-database, x-node-tools-mcp-settings, x-node-tools-server-settings, x-super-toolbox-account, x-super-toolbox-database, x-super-toolbox-mcp-settings, x-super-toolbox-server-settings";

async fn cors(State(origins): State<Origins>, mut req: Request, next: Next) -> Response {
    if req.extensions().get::<MatchedPath>().is_none()
        || !crate::service_connections::remote_api(req.uri().path())
    {
        return next.run(req).await;
    }
    let headers = req.headers();
    let mut sources = headers.get_all(ORIGIN).iter();
    let origin = sources
        .next()
        .filter(|v| sources.next().is_none() && origins.0.contains(v))
        .cloned();
    let Some(origin) = origin else {
        let mut res = next.run(req).await;
        res.headers_mut()
            .append(VARY, HeaderValue::from_static("Origin"));
        return res;
    };
    let mut response = if req.method() == "OPTIONS" {
        let method = headers
            .get(ACCESS_CONTROL_REQUEST_METHOD)
            .and_then(|v| v.to_str().ok());
        if !method.is_some_and(|m| METHODS.split(", ").any(|allowed| m == allowed))
            || !headers
                .get_all(ACCESS_CONTROL_REQUEST_HEADERS)
                .iter()
                .all(|v| {
                    v.to_str().is_ok_and(|names| {
                        names.split(',').all(|name| {
                            HEADERS
                                .split(", ")
                                .any(|allowed| allowed.eq_ignore_ascii_case(name.trim()))
                        })
                    })
                })
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        let mut res = StatusCode::NO_CONTENT.into_response();
        res.headers_mut().insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static(METHODS),
        );
        res.headers_mut().insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(HEADERS),
        );
        res
    } else {
        if [
            "x-node-tools-desktop",
            "x-node-tools-service",
            "x-super-toolbox-desktop",
            "x-super-toolbox-service",
            "authorization",
        ]
        .iter()
        .any(|h| headers.contains_key(*h))
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        req.extensions_mut().insert(Allowed);
        let mut res = next.run(req).await;
        res.headers_mut().insert(
            ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("content-disposition, content-range, accept-ranges"),
        );
        res
    };
    response
        .headers_mut()
        .insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    response
        .headers_mut()
        .append(VARY, HeaderValue::from_static("Origin"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, routing::post};
    use tower::ServiceExt;

    const WEB: &str = "https://web.example.com";

    #[test]
    fn rejects_non_origins() {
        for value in [
            "*",
            "null",
            "https://*.example.com",
            "https://a/path",
            "https://a@b",
            "file:///",
        ] {
            assert!(Origins::parse(vec![value.into()]).is_err());
        }
    }

    #[tokio::test]
    async fn only_named_frontends_can_preflight_and_read_api_responses() {
        let dir = tempfile::tempdir().unwrap();
        let api = Router::new()
            .route(
                "/accounts/login",
                post(|| async { StatusCode::UNAUTHORIZED }),
            )
            .route("/serviceConnections", post(|| async { StatusCode::OK }));
        let app = crate::transport(api, dir.path(), None, false, dir.path()).unwrap();
        let request = |method: &str, path: &str, origin: &str, headers: &str| {
            axum::http::Request::builder()
                .method(method)
                .uri(path)
                .header(HOST, "api.example.com")
                .header(ORIGIN, origin)
                .header("sec-fetch-site", "same-site")
                .header(ACCESS_CONTROL_REQUEST_METHOD, "POST")
                .header(ACCESS_CONTROL_REQUEST_HEADERS, headers)
                .body(Body::empty())
                .unwrap()
        };
        let login = "/accounts/login";
        let res = app
            .clone()
            .oneshot(request("POST", login, WEB, ""))
            .await
            .unwrap();
        assert!(!res.headers().contains_key(ACCESS_CONTROL_ALLOW_ORIGIN));
        assert_ne!(res.status(), StatusCode::UNAUTHORIZED);
        let app = Origins::parse(vec![WEB.into()]).unwrap().apply(app);
        for (method, status) in [
            ("OPTIONS", StatusCode::NO_CONTENT),
            ("POST", StatusCode::UNAUTHORIZED),
        ] {
            let res = app
                .clone()
                .oneshot(request(
                    method,
                    login,
                    WEB,
                    "content-type, X-Super-Toolbox-Account",
                ))
                .await
                .unwrap();
            assert_eq!(res.status(), status);
            assert_eq!(res.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], WEB);
            assert!(!res.headers().contains_key(ACCESS_CONTROL_ALLOW_CREDENTIALS));
        }
        for req in [
            request("OPTIONS", login, WEB, "X-Super-Toolbox-Desktop"),
            request("OPTIONS", login, WEB, "x-super-toolbox-service"),
            request("OPTIONS", login, WEB, "authorization"),
            request("POST", login, "https://other.example.com", ""),
            request("POST", "/serviceConnections", WEB, ""),
        ] {
            let res = app.clone().oneshot(req).await.unwrap();
            assert!(!res.headers().contains_key(ACCESS_CONTROL_ALLOW_ORIGIN));
            assert_ne!(res.status(), StatusCode::UNAUTHORIZED);
        }
    }
}
