//! Portable v1 backups. Never mix delegated resources into the local vault.
//! HTTP snapshots and credential replacement need the existing runtime hooks.
mod export;

use super::{error, success, trim, Host};
use crate::storage::crypto::Crypto;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use zeroize::Zeroizing;

// Catalog order is part of the preview contract. Table names are constants,
// not names read from the file.
const CATALOG: [(&str, &str, &str); 5] = [
    ("json", "jsonEdit", "json_edit"),
    ("sql", "sqlProjects", "sql_project"),
    ("redis", "redis", "redis_account"),
    ("cos", "cos", "cos_account"),
    ("mysql", "mysql", "mysql_conn"),
];

fn ordinary_json(db: &Connection) -> Option<()> {
    // The JS store expires pending uploads and handles chunk metadata.
    let busy: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM json_edit_upload) OR
               EXISTS(SELECT 1 FROM json_edit WHERE coalesce(large,'')!='')",
            [],
            |r| r.get(0),
        )
        .ok()?;
    (!busy).then_some(())
}

// Keep large drafts and credential values in the zeroized plaintext buffer.
// Only names and IDs need to be decoded to generate a preview.
#[derive(serde::Deserialize)]
struct Metadata {
    name: String,
    id: String,
}

fn preview(db: &Connection, plain: &str) -> Option<Value> {
    let inner: HashMap<String, &serde_json::value::RawValue> = serde_json::from_str(plain).ok()?;
    if inner.contains_key("http") {
        return None;
    }
    let mut items = Vec::new();
    for (kind, field, table) in CATALOG {
        let records: Vec<Metadata> = serde_json::from_str(inner.get(field)?.get()).ok()?;
        if records.is_empty() {
            continue;
        }
        if kind == "json" {
            ordinary_json(db)?;
        }
        // The corresponding account lists reject malformed local profiles.
        let fields = match kind {
            "mysql" => "name,transport_json,settings_json",
            "cos" => "name,custom_domain",
            _ => "name",
        };
        let mut stmt = db.prepare(&format!("SELECT {fields} FROM {table}")).ok()?;
        let mut rows = stmt.query([]).ok()?;
        let mut names = HashSet::new();
        while let Some(row) = rows.next().ok()? {
            if kind == "cos" {
                export::domain(row)?;
            }
            if kind == "mysql" {
                export::object(row, "transport_json")?;
                export::object(row, "settings_json")?;
            }
            names.insert(row.get::<_, String>(0).ok()?);
        }
        for Metadata { name, id } in records {
            items.push(
                json!({"kind":kind,"sourceId":id,"name":name,"conflict":names.contains(&name)}),
            );
        }
    }
    Some(success(json!({"items":items})))
}

enum Change<'a> {
    Create(String, &'a str),
    Overwrite(String, &'a str),
}

// Resolve every decision against the original snapshot before the first write.
// Delegate noncanonical names or invalid actions for exact legacy errors.
fn plan_json<'a>(
    db: &Connection,
    inner: &'a Value,
    decisions: &[Value],
) -> Option<Vec<Change<'a>>> {
    for (_, field, _) in &CATALOG[1..] {
        if !inner[*field].as_array()?.is_empty() {
            return None;
        }
    }
    ordinary_json(db)?;
    let files = inner["jsonEdit"].as_array()?;
    if files.len() != decisions.len() {
        return None;
    }
    let mut choices = HashMap::new();
    for d in decisions {
        if d["kind"] != "json" || choices.insert(d["sourceId"].as_str()?, d).is_some() {
            return None;
        }
    }
    // The portable v1 format only identifies overwrite targets by name.
    // Delegate ambiguous cases to the adapter for a descriptive error.
    if db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM json_edit GROUP BY name HAVING count(*)>1)",
            [],
            |row| row.get::<_, bool>(0),
        )
        .ok()?
    {
        return None;
    }
    let mut stmt = db.prepare("SELECT name,id FROM json_edit").ok()?;
    let local = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .ok()?
        .collect::<rusqlite::Result<HashMap<_, _>>>()
        .ok()?;
    let mut reserved = HashSet::new();
    let mut plan = Vec::new();
    for file in files {
        let choice = choices.remove(file["id"].as_str()?)?;
        let name = file["name"].as_str()?;
        let text = file["jsonText"].as_str()?;
        if name.is_empty() || trim(name) != name || name.encode_utf16().count() > 255 {
            return None;
        }
        let write = match (local.get(name), choice["action"].as_str()?) {
            (Some(_), "skip") => continue,
            (Some(id), "overwrite") => {
                if !reserved.insert(name.to_owned()) {
                    return None;
                }
                plan.push(Change::Overwrite(id.clone(), text));
                continue;
            }
            (None, "create") => name.to_owned(),
            (Some(_), "rename") => {
                let suffix = trim(choice["suffix"].as_str()?);
                if suffix.is_empty() {
                    return None;
                }
                let separator = if suffix.starts_with('-') { "" } else { "-" };
                format!("{name}{separator}{suffix}")
            }
            _ => return None,
        };
        if write.encode_utf16().count() > 255
            || local.contains_key(&write)
            || !reserved.insert(write.clone())
        {
            return None;
        }
        plan.push(Change::Create(write, text));
    }
    Some(plan)
}

fn apply_json(db: &Connection, plan: Vec<Change<'_>>) -> rusqlite::Result<()> {
    for change in plan {
        match change {
            Change::Create(name, text) => {
                db.execute(
                    "INSERT INTO json_edit(id,update_at,name,json_text) VALUES(?,unixepoch(),?,?)",
                    params![uuid::Uuid::new_v4().to_string(), name, text],
                )?;
            }
            Change::Overwrite(id, text) => {
                db.execute(
                    "UPDATE json_edit SET update_at=unixepoch(),json_text=? WHERE id=?",
                    params![text, id],
                )?;
            }
        }
    }
    Ok(())
}

pub(super) fn dispatch(host: &Host, input: &Value) -> Option<Result<Value, String>> {
    if input.get("op").is_some()
        || input["method"] != "POST"
        || input
            .get("shares")
            .is_some_and(|v| !v.as_array().is_some_and(Vec::is_empty))
    {
        return None;
    }
    let path = input["path"].as_str()?.strip_prefix("dataShare/")?;
    let path = path.strip_suffix('/').unwrap_or(path);
    if !matches!(path, "export" | "preview" | "commit") {
        return None;
    }
    host.user_key.as_ref()?;
    let body = &input["body"];
    let key = body["shareKey"].as_str()?;
    if path == "commit"
        && !body["decisions"]
            .as_array()?
            .iter()
            .all(|d| d["kind"] == "json")
    {
        return None;
    }
    if key.encode_utf16().count() < 6 {
        return Some(Ok(error(400, "分享密钥长度不能少于 6 位")));
    }
    if path == "export" {
        if body.get("confirmShareKey").is_some_and(|v| v != key) {
            return Some(Ok(error(400, "两次输入的分享密钥不一致")));
        }
        return export::seal(host, body["categories"].as_array()?, key);
    }
    let envelope = &body["envelope"];
    if !matches!(
        envelope["format"].as_str()?,
        "super-toolbox-share" | "node-tools-share"
    ) || envelope["innerVersion"] != 1
    {
        return None;
    }
    let cipher = envelope["ciphertext"].as_str()?;
    let Ok(plain) = Crypto::default().call("decrypt", cipher.to_owned(), key.to_owned()) else {
        return Some(Ok(error(400, "分享密钥不正确或文件损坏")));
    };
    let plain = Zeroizing::new(plain);
    if path == "preview" {
        let tx = host.db.unchecked_transaction().ok()?;
        return Some(Ok(preview(&tx, &plain)?));
    }
    let inner: Value = serde_json::from_str(&plain).ok()?;
    drop(plain);
    if inner.get("http").is_some() {
        return None;
    }
    let tx = host.db.unchecked_transaction().ok()?;
    let plan = plan_json(&tx, &inner, body["decisions"].as_array()?)?;
    // Once a write starts, never fall through and replay after an error.
    Some(
        apply_json(&tx, plan)
            .and_then(|()| tx.commit())
            .map(|()| success(Value::Null))
            .map_err(|e| e.to_string()),
    )
}

#[cfg(test)]
mod tests;
