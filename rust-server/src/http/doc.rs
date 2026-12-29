use axum::{
    extract::{FromRequest, Multipart, Request},
    response::{IntoResponse, Response},
};
use serde_json::json;
#[path = "word.rs"]
mod word;
pub(super) async fn handle(req: Request) -> Result<Response, String> {
    let mut form = Multipart::from_request(req, &())
        .await
        .map_err(|e| e.to_string())?;
    let part = form
        .next_field()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("请选择 .doc 文件")?;
    let name = part.file_name().unwrap_or("").to_owned();
    if !name.to_ascii_lowercase().ends_with(".doc") {
        return Err("请选择 .doc 文件".into());
    }
    let data = part.bytes().await.map_err(|e| e.to_string())?;
    let html = tokio::task::spawn_blocking(move || word::convert(&data))
        .await
        .map_err(|e| e.to_string())??;
    Ok(crate::ok(json!({"html":html,"filename":name})).into_response())
}
