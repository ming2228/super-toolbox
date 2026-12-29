use crate::{error, ok, service_connections::Connections, AppDownloads, Desktop};
use axum::{
    extract::{Query, Request},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::path::{Path, PathBuf};

// Called before opening the desktop router, so the legacy environment option
// selects a saved service without running an untrusted remote WebView.
pub fn bootstrap_service_connection(data: &Path, origin: &str) -> Result<String, String> {
    std::fs::create_dir_all(data).map_err(|e| e.to_string())?;
    Connections::new(data).bootstrap(origin)
}

pub(super) struct Services {
    logs: crate::desktop_logs::Logs,
    connections: Connections,
    download_dir: Option<PathBuf>,
    history: PathBuf,
    token: String,
}

impl Services {
    pub(super) fn new(data: &Path, desktop: &Desktop) -> Self {
        Self {
            logs: crate::desktop_logs::Logs::new(data),
            connections: Connections::new(data),
            download_dir: desktop.download_dir.clone(),
            history: data.join("service-downloads"),
            token: desktop.token.clone(),
        }
    }
    pub(super) async fn dispatch(&self, req: Request, next: Next) -> Response {
        let path = req.uri().path();
        let remote = req.headers().contains_key("x-super-toolbox-service");
        if path != "/desktopLogs"
            && !remote
            && path != "/serviceConnections"
            && !path.starts_with("/serviceConnections/")
        {
            return next.run(req).await;
        }
        // No guest, MCP bearer or media-ticket exceptions on the client API.
        if !req
            .headers()
            .get("x-super-toolbox-desktop")
            .is_some_and(|v| v == self.token.as_str())
        {
            return axum::http::StatusCode::FORBIDDEN.into_response();
        }
        let mut res = if path == "/desktopLogs" {
            match self.logs.handle(req, &self.connections).await {
                Ok(value) => ok(value).into_response(),
                Err(e) if e == crate::service_connections::OFFLINE => {
                    error(503, &e).into_response()
                }
                Err(e) => error(400, &e).into_response(),
            }
        } else if remote && (path == "/appDownloads" || path.starts_with("/appDownloads/")) {
            match self.download(req).await {
                Ok(result) => ok(result).into_response(),
                Err(e) => error(400, &e).into_response(),
            }
        } else {
            self.connections.handle(req).await
        };
        res.headers_mut()
            .insert("cache-control", "no-store".parse().unwrap());
        res
    }
    async fn download(&self, req: Request) -> Result<serde_json::Value, String> {
        // Resolve ownership on the selected server. Never send the file to that server
        // or open the local desktop account's download history for a remote user.
        let owner = self.connections.remote_user(req.headers()).await?;
        let id = req.headers()["x-super-toolbox-service"]
            .to_str()
            .map_err(|e| e.to_string())?;
        let service = uuid::Uuid::parse_str(id).map_err(|e| e.to_string())?;
        let user = if owner == "root" {
            owner
        } else {
            uuid::Uuid::parse_str(&owner)
                .map_err(|_| "远程用户标识无效")?
                .to_string()
        };
        let dir = self.history.join(service.to_string()).join(user);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let downloads = AppDownloads::new(&dir, self.download_dir.clone());
        let path = req.uri().path().trim_start_matches('/').to_string();
        let Query(query) = Query::try_from_uri(req.uri()).map_err(|e| e.to_string())?;
        downloads.handle(&path, query, req).await
    }
}
