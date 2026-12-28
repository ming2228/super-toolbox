use axum::{
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};

pub(super) fn same_origin(input: &HeaderMap) -> bool {
    let host = input.get("host").and_then(|v| v.to_str().ok());
    input.get_all("origin").iter().all(|origin| {
        host.is_some_and(|host| {
            origin == format!("http://{host}").as_str()
                || origin == format!("https://{host}").as_str()
        })
    }) && input
        .get_all("sec-fetch-site")
        .iter()
        .all(|v| v == "same-origin" || v == "none")
}

// Pass only routing headers to the protocol adapter. Reject duplicates rather
// than allowing an intermediary and the tool dispatcher to choose different values.
pub(super) fn headers(input: &HeaderMap) -> Value {
    let mut out = json!({});
    for (header, key) in [
        ("mcp-protocol-version", "version"),
        ("mcp-method", "method"),
        ("mcp-name", "name"),
    ] {
        let mut values = input.get_all(header).iter();
        let Some(first) = values.next() else { continue };
        let Ok(value) = first.to_str() else {
            return json!({"invalid":true});
        };
        if values.next().is_some() || value.is_empty() {
            return json!({"invalid":true});
        }
        if key == "name" {
            if let Some(encoded) = value
                .strip_prefix("=?base64?")
                .and_then(|s| s.strip_suffix("?="))
            {
                let Some(decoded) = STANDARD
                    .decode(encoded)
                    .ok()
                    .and_then(|v| String::from_utf8(v).ok())
                else {
                    return json!({"invalid":true});
                };
                out[key] = Value::String(decoded);
                continue;
            }
        }
        out[key] = json!(value);
    }
    out
}

pub(super) fn respond(mut reply: Value) -> Response {
    let Some(fields) = reply.as_object_mut() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let status = match fields.remove("httpStatus").and_then(|v| v.as_u64()) {
        Some(400) => StatusCode::BAD_REQUEST,
        Some(404) => StatusCode::NOT_FOUND,
        _ => StatusCode::OK,
    };
    if let Some(info) = fields.remove("modernServerInfo") {
        let result = &mut reply["result"];
        result["resultType"] = json!("complete");
        result["_meta"]["io.modelcontextprotocol/serverInfo"] = info;
    }
    (status, Json(reply)).into_response()
}
