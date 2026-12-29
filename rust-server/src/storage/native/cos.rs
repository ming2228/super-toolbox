use super::{error, success, trim, Host};
use crate::storage::crypto::Crypto;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

fn valid(v: &Value) -> bool {
    v.as_object().is_some_and(|m| {
        m.iter().all(|(bucket, list)| {
            !trim(bucket).is_empty()
                && list.as_array().is_some_and(|rows| {
                    rows.iter()
                        .all(|r| r["name"].is_string() && r["type"].is_string())
                })
        })
    })
}
fn public(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let domain =
        serde_json::from_str::<Value>(&row.get::<_, String>("custom_domain")?).unwrap_or_default();
    Ok(
        json!({"id":row.get::<_,String>("id")?,"name":row.get::<_,String>("name")?,"customDomain":domain,"updateAt":row.get::<_,i64>("update_at")?}),
    )
}
pub(super) fn dispatch(host: &Host, req: &Value) -> Option<Result<Value, String>> {
    if req
        .get("shares")
        .is_some_and(|s| !s.as_array().is_some_and(Vec::is_empty))
    {
        return None;
    }
    let body = &req["body"];
    let (action, id) = if req["op"] == "cos" {
        ("credentials", body["connectionId"].as_str()?)
    } else {
        if req.get("op").is_some() {
            return None;
        }
        let method = req["method"].as_str()?;
        let path = req["path"].as_str()?;
        match (method, path) {
            ("GET" | "POST", "tencentCos/connections") => (method, ""),
            ("PUT" | "DELETE", p) => (method, p.strip_prefix("tencentCos/connections/")?),
            _ => return None,
        }
    };
    if !matches!(action, "GET" | "POST")
        && (id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let db = &host.db;
    let missing = || error(404, "连接不存在");
    if action == "GET" {
        let mut stmt = db
            .prepare_cached("SELECT id,name,custom_domain,update_at FROM cos_account ORDER BY name")
            .ok()?;
        let rows = stmt
            .query_map([], public)
            .ok()?
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        if rows.iter().any(|r| !valid(&r["customDomain"])) {
            return None;
        }
        return Some(Ok(success(Value::Array(rows))));
    }
    if action == "DELETE" {
        return Some(
            db.execute("DELETE FROM cos_account WHERE id=?", [id])
                .map(|n| {
                    if n == 0 {
                        missing()
                    } else {
                        success(Value::Null)
                    }
                })
                .map_err(|e| e.to_string()),
        );
    }
    if action != "credentials"
        && (!body["name"].is_string()
            || ["secretId", "secretKey"]
                .iter()
                .any(|k| body.get(k).is_some_and(|v| !v.is_string()))
            || body.get("customDomain").is_some_and(|v| !valid(v)))
    {
        return None;
    }
    let material: String = host
        .user_key
        .as_ref()?
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect();
    let keys = Crypto::default();
    let decrypt = |raw: String| keys.call("decrypt", raw, material.clone());
    let tx = db.unchecked_transaction().ok()?;
    let existing = tx
        .query_row(
            "SELECT secret_id_enc,secret_key_enc,custom_domain FROM cos_account WHERE id=?",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
        .ok()?;
    let name = trim(body["name"].as_str().unwrap_or(""));
    if action != "POST" && existing.is_none() {
        return Some(Ok(missing()));
    }
    if action != "credentials"
        && tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM cos_account WHERE name=? AND id<>?)",
                [name, id],
                |r| r.get::<_, bool>(0),
            )
            .ok()?
    {
        return Some(Ok(error(400, "连接名称已存在")));
    }
    let mut sid = trim(body["secretId"].as_str().unwrap_or("")).to_owned();
    let mut secret = body["secretKey"].as_str().unwrap_or("").to_owned();
    let mut domain = body
        .get("customDomain")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if action == "POST" {
        if sid.is_empty() || secret.is_empty() {
            return Some(Ok(error(400, "SecretId 与 SecretKey 不能为空")));
        }
    } else {
        let (a, b, d) = existing?;
        if action == "credentials" || body.get("customDomain").is_none() {
            domain = serde_json::from_str(&d).ok()?;
            if !valid(&domain) {
                return None;
            }
        }
        if action == "credentials" || sid.is_empty() {
            sid = decrypt(a).ok()?
        }
        if action == "credentials" || secret.is_empty() {
            secret = decrypt(b).ok()?
        }
        if action == "credentials" {
            return Some(Ok(success(
                json!({"secretId":sid,"secretKey":secret,"customDomain":domain}),
            )));
        }
    }
    let sid = keys.call("encrypt", sid, material.clone()).ok()?;
    let secret = keys.call("encrypt", secret, material).ok()?;
    let id = if action == "POST" {
        super::next_id().ok()?
    } else {
        id.to_owned()
    };
    let save = || -> rusqlite::Result<Value> {
        let sql = if action == "POST" {
            "INSERT INTO cos_account(name,secret_id_enc,secret_key_enc,custom_domain,id,update_at) VALUES (?,?,?,?,?,unixepoch())"
        } else {
            "UPDATE cos_account SET name=?,secret_id_enc=?,secret_key_enc=?,custom_domain=?,update_at=unixepoch() WHERE id=?"
        };
        tx.execute(sql, params![name, sid, secret, domain.to_string(), id])?;
        let row = tx.query_row(
            "SELECT id,name,custom_domain,update_at FROM cos_account WHERE id=?",
            [id],
            public,
        )?;
        tx.commit()?;
        Ok(success(row))
    };
    Some(save().map_err(|e| e.to_string()))
}
