use super::{ordinary_json, CATALOG};
use crate::storage::{
    crypto::Crypto,
    native::{success, trim},
    Host,
};
use rusqlite::{Connection, Row};
use serde_json::{json, Value};
use zeroize::Zeroizing;

struct Reader<'a> {
    db: &'a Connection,
    keys: Crypto,
    material: Zeroizing<String>,
}

fn text(row: &Row<'_>, field: &str) -> Option<String> {
    row.get(field).ok()
}
pub(super) fn object(row: &Row<'_>, field: &str) -> Option<Value> {
    let v: Value = serde_json::from_str(&text(row, field)?).ok()?;
    v.is_object().then_some(v)
}

pub(super) fn domain(r: &Row<'_>) -> Option<Value> {
    let domain = object(r, "custom_domain")?;
    for (bucket, rules) in domain.as_object()? {
        if trim(bucket).is_empty() {
            return None;
        }
        for rule in rules.as_array()? {
            rule["name"].as_str()?;
            rule["type"].as_str()?;
        }
    }
    Some(domain)
}

impl Reader<'_> {
    fn secret(&self, r: &Row<'_>, field: &str) -> Option<String> {
        self.keys
            .call("decrypt", text(r, field)?, self.material.to_string())
            .ok()
    }
    fn project(&self, r: &Row<'_>, item: &mut Value) -> Option<()> {
        let schema = object(r, "schema_json")?;
        // Delegate unusual historical schemas so the DDL converter still runs.
        for t in schema["tables"].as_array()? {
            t["primaryKey"].as_array()?;
            for c in t["columns"].as_array()? {
                if !c["defaultValue"].is_string() && c.get("defaultValue") != Some(&Value::Null) {
                    return None;
                }
                c["comment"].as_str()?;
            }
            for idx in t["indexes"].as_array()? {
                idx["columns"].as_array()?;
            }
            for fk in t["foreignKeys"].as_array()? {
                fk["columns"].as_array()?;
                fk["refColumns"].as_array()?;
            }
            t["comment"].as_str()?;
        }
        let source = text(r, "source")?;
        for (field, col) in [("username", "username_enc"), ("password", "password_enc")] {
            item[field] = if source == "connection" && !text(r, col)?.is_empty() {
                self.secret(r, col)?.into()
            } else {
                Value::String(String::new())
            };
        }
        item["source"] = source.into();
        item["dialect"] = text(r, "dialect")?.into();
        item["schemaJson"] = schema.to_string().into();
        for (field, col) in [
            ("host", "host"),
            ("dbName", "db_name"),
            ("sqlitePath", "sqlite_path"),
        ] {
            item[field] = r.get::<_, Option<String>>(col).ok()?.into();
        }
        item["port"] = r.get::<_, Option<i64>>("port").ok()?.into();
        for (field, sql, parent) in [
            (
                "folders",
                "SELECT id,name,sort_order,parent_id FROM sql_folder WHERE project_id=?",
                "parentId",
            ),
            (
                "snippets",
                "SELECT id,name,sort_order,folder_id,content FROM sql_snippet WHERE project_id=?",
                "folderId",
            ),
        ] {
            let mut stmt = self.db.prepare_cached(sql).ok()?;
            let mut rows = stmt.query([item["id"].as_str()?]).ok()?;
            let mut children = Vec::new();
            while let Some(row) = rows.next().ok()? {
                let mut child = json!({"id":text(row,"id")?,"name":text(row,"name")?,"sortOrder":row.get::<_,i64>(2).ok()?});
                child[parent] = row.get::<_, Option<String>>(3).ok()?.into();
                if field == "snippets" {
                    child["content"] = text(row, "content")?.into();
                }
                children.push(child);
            }
            drop(rows);
            item[field] = Value::Array(children);
        }
        Some(())
    }

    fn collect(&self, kind: &str, table: &str) -> Option<Vec<Value>> {
        if kind == "json" {
            ordinary_json(self.db)?;
        }
        let order = if matches!(kind, "redis" | "cos") {
            "name"
        } else {
            "update_at DESC"
        };
        let mut stmt = self
            .db
            .prepare(&format!("SELECT * FROM {table} ORDER BY {order}"))
            .ok()?;
        let mut rows = stmt.query([]).ok()?;
        let mut records = Vec::new();
        while let Some(r) = rows.next().ok()? {
            let id = text(r, "id")?;
            if matches!(kind, "redis" | "cos" | "mysql") && id.starts_with("share-") {
                return None;
            }
            let mut item = json!({"id":id,"name":text(r,"name")?});
            if matches!(kind, "redis" | "mysql") {
                item["host"] = text(r, "host")?.into();
                item["port"] = r.get::<_, i64>("port").ok()?.into();
                item["password"] = self.secret(r, "password_enc")?.into();
            }
            match kind {
                "json" => item["jsonText"] = text(r, "json_text")?.into(),
                "sql" => self.project(r, &mut item)?,
                "redis" => {
                    item["db"] = r.get::<_, i64>("db").ok()?.into();
                    item["tls"] = (r.get::<_, i64>("tls").ok()? == 1).into();
                    if let Some(delimiter) = r
                        .get::<_, Option<String>>("key_delimiter")
                        .ok()?
                        .filter(|s| !s.is_empty())
                    {
                        item["keyDelimiter"] = delimiter.into();
                    }
                    item["username"] = self.secret(r, "username_enc")?.into();
                }
                "cos" => {
                    let domain = domain(r)?;
                    item["secretId"] = self.secret(r, "secret_id_enc")?.into();
                    item["secretKey"] = self.secret(r, "secret_key_enc")?.into();
                    item["customDomain"] = domain.to_string().into();
                }
                "mysql" => {
                    item["user"] = text(r, "user")?.into();
                    item["settings"] = object(r, "settings_json")?;
                    let transport = object(r, "transport_json")?;
                    let tls = transport.get("tls").map_or(Some(false), Value::as_bool)?;
                    let public = transport
                        .get("serverPublicKey")
                        .map_or(Some(""), Value::as_str)?;
                    let ssh = transport.get("ssh").is_some();
                    if ssh {
                        transport["ssh"].as_object()?;
                    }
                    if !text(r, "ssh_secret_enc")?.is_empty() {
                        let secret = self.secret(r, "ssh_secret_enc")?;
                        if ssh {
                            item["sshSecret"] = secret.into();
                        }
                    }
                    item["transport"] = if tls || !public.is_empty() || ssh {
                        transport
                    } else {
                        json!({})
                    };
                }
                _ => return None,
            }
            records.push(item);
        }
        Some(records)
    }
}

pub(super) fn seal(host: &Host, categories: &[Value], key: &str) -> Option<Result<Value, String>> {
    if categories.is_empty()
        || categories
            .iter()
            .any(|v| !CATALOG.iter().any(|(kind, _, _)| v == *kind))
    {
        return None;
    }
    let tx = host.db.unchecked_transaction().ok()?;
    let reader = Reader {
        db: &tx,
        keys: Crypto::default(),
        material: Zeroizing::new(
            host.user_key
                .as_ref()?
                .iter()
                .map(|v| format!("{v:02x}"))
                .collect(),
        ),
    };
    let now = time::OffsetDateTime::now_utc();
    let timestamp = format!(
        "{}T{:02}:{:02}:{:02}.{:03}Z",
        now.date(),
        now.hour(),
        now.minute(),
        now.second(),
        now.millisecond()
    );
    let mut inner = json!({"exportedAt":timestamp,"categories":categories});
    for (kind, field, table) in CATALOG {
        inner[field] = Value::Array(if categories.iter().any(|v| v == kind) {
            reader.collect(kind, table)?
        } else {
            Vec::new()
        });
    }
    // Release both the SQLite snapshot and the local credential key before sealing.
    drop(reader);
    drop(tx);
    let plain = serde_json::to_string(&inner).ok()?;
    drop(inner);
    Some(
        Crypto::default()
            .call("encrypt", plain, key.to_owned())
            .map(|cipher| {
                success(json!({
                    "format":"super-toolbox-share","innerVersion":1,"ciphertext":cipher
                }))
            }),
    )
}
