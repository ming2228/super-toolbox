// User values are bound, SQL identifiers are quoted separately.
#[cfg(unix)]
mod transport;

use serde_json::{json, Value};
use sqlx::{
    mysql::{MySqlConnectOptions, MySqlRow, MySqlSslMode},
    Connection, MySqlConnection, Row,
};
use std::collections::HashMap;
pub(crate) type Error = Box<dyn std::error::Error + Send + Sync>;
// MySQL may label textual metadata as binary. Skip the column type check only
// for known metadata fields. SQLx still validates UTF-8 during decoding.
pub(super) fn metadata_text(row: &MySqlRow, index: usize) -> Result<String, sqlx::Error> {
    row.try_get_unchecked(index)
}

pub(super) fn optional_metadata_text(
    row: &MySqlRow,
    index: usize,
) -> Result<Option<String>, sqlx::Error> {
    row.try_get_unchecked(index)
}

pub(super) fn first_text(row: MySqlRow) -> Result<String, sqlx::Error> {
    metadata_text(&row, 0)
}

pub(crate) fn ident(value: &str) -> Result<String, Error> {
    if value.is_empty() || value.contains('\0') || value.chars().count() > 64 {
        return Err("无效的数据库标识符".into());
    }
    Ok(format!("`{}`", value.replace('`', "``")))
}
pub(crate) async fn connect(cfg: &Value) -> Result<MySqlConnection, Error> {
    let t = &cfg["transport"];
    let host = cfg["host"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("主机未填写")?;
    let port = u16::try_from(cfg["port"].as_u64().ok_or("无效端口")?)?;
    let mut options = MySqlConnectOptions::new()
        .host(host)
        .port(port)
        .username(cfg["user"].as_str().ok_or("无效用户")?)
        .password(cfg["password"].as_str().unwrap_or(""))
        .ssl_mode(MySqlSslMode::Disabled);
    if t["tls"] == true {
        options = options.ssl_mode(MySqlSslMode::VerifyIdentity);
        if let Some(ca) = t["ca"].as_str().filter(|s| !s.is_empty()) {
            options = options.ssl_ca_from_pem(ca.as_bytes().to_vec())
        }
    }
    if !t["ssh"].is_null() || t["serverPublicKey"].as_str().is_some_and(|v| !v.is_empty()) {
        #[cfg(unix)]
        return transport::connect(cfg, options, host, port).await;
        #[cfg(not(unix))]
        return Err("此系统暂不支持 SSH 与固定公钥".into());
    }
    Ok(MySqlConnection::connect_with(&options).await?)
}
pub(crate) async fn run(
    conn: &mut MySqlConnection,
    cfg: &Value,
    action: &str,
    q: &HashMap<String, String>,
    body: &Value,
) -> Result<Value, Error> {
    let readonly = cfg["settings"]["readOnly"] == true;
    let db = q.get("database").map(String::as_str).unwrap_or("");
    let permitted = |name: &str| {
        cfg["settings"]["databases"]
            .as_array()
            .is_none_or(|list| list.iter().any(|v| v == name))
    };
    if !db.is_empty() && !permitted(db) {
        return Err("未选择该数据库".into());
    }
    if matches!(action, "test" | "databases" | "search") {
        let version: String = sqlx::query("SELECT VERSION()")
            .try_map(first_text)
            .fetch_one(&mut *conn)
            .await?;
        let mut databases: Vec<String> = sqlx::query("SHOW DATABASES")
            .try_map(first_text)
            .fetch_all(&mut *conn)
            .await?;
        databases.retain(|v| permitted(v));
        if action != "search" {
            return Ok(json!({"version":version,"databases":databases}));
        }
        let term = q.get("q").ok_or("缺少搜索词")?.to_lowercase();
        let matches:Vec<_> = sqlx::query("SELECT TABLE_SCHEMA,TABLE_NAME,CAST(TABLE_TYPE AS CHAR CHARACTER SET utf8mb4) FROM information_schema.TABLES WHERE LOCATE(?,LOWER(TABLE_NAME))>0 LIMIT 1000")
            .bind(&term)
            .try_map(|r| Ok((metadata_text(&r, 0)?, metadata_text(&r, 1)?, metadata_text(&r, 2)?)))
            .fetch_all(&mut *conn).await?.into_iter()
            .filter(|(schema,_,_)| permitted(schema))
            .map(|(schema,name,kind)| json!({"database":schema,"name":name,"type":if kind=="VIEW"{"view"}else{"table"}}))
            .collect();
        databases.retain(|d| d.to_lowercase().contains(&term));
        return Ok(json!({"databases":databases,"matches":matches}));
    }
    if action == "completion" {
        let rows:Vec<(String,String,String)> = sqlx::query("SELECT TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE (?='' OR TABLE_SCHEMA=?) ORDER BY TABLE_SCHEMA,TABLE_NAME,ORDINAL_POSITION LIMIT 50000")
            .bind(db)
            .bind(db)
            .try_map(|r| Ok((metadata_text(&r,0)?,metadata_text(&r,1)?,metadata_text(&r,2)?)))
            .fetch_all(&mut *conn)
            .await?;
        return Ok(json!(rows
            .into_iter()
            .filter(|r| permitted(&r.0))
            .collect::<Vec<_>>()));
    }
    if action == "tables" {
        let tables:Vec<(String,String)> = sqlx::query("SELECT TABLE_NAME,CAST(TABLE_TYPE AS CHAR CHARACTER SET utf8mb4) FROM information_schema.TABLES WHERE TABLE_SCHEMA=? ORDER BY TABLE_NAME")
            .bind(db)
            .try_map(|r| Ok((metadata_text(&r,0)?,metadata_text(&r,1)?)))
            .fetch_all(&mut *conn)
            .await?;
        return Ok(Value::Array(
            tables
                .into_iter()
                .map(
                    |(name, kind)| json!({"name":name,"type":if kind=="VIEW"{"view"}else{"table"}}),
                )
                .collect(),
        ));
    }
    let table = q.get("table").ok_or("缺少表名")?;
    let target = format!("{}.{}", ident(db)?, ident(table)?);
    let (kind,comment):(String,String) = sqlx::query("SELECT CAST(TABLE_TYPE AS CHAR CHARACTER SET utf8mb4),CAST(TABLE_COMMENT AS CHAR CHARACTER SET utf8mb4) FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?")
            .bind(db)
            .bind(table)
            .try_map(|r| Ok((metadata_text(&r,0)?,metadata_text(&r,1)?)))
            .fetch_one(&mut *conn)
            .await?;
    let kind = if kind == "VIEW" { "view" } else { "table" };
    if action.starts_with("ddl") {
        let ddl: String = sqlx::query(&format!("SHOW CREATE TABLE {target}"))
            .try_map(|r| metadata_text(&r, 1))
            .fetch_one(&mut *conn)
            .await?;
        let indexes:Vec<String> = sqlx::query("SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME=?")
            .bind(db)
            .bind(table)
            .try_map(first_text)
            .fetch_all(&mut *conn)
            .await?;
        return Ok(
            json!({"target":{"connectionId":cfg["id"],"database":db,"table":table},"kind":kind,"sql":ddl,"comment":comment,"indexes":indexes}),
        );
    }
    let rows = sqlx::query("SELECT COLUMN_NAME,COLUMN_TYPE,DATA_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA,COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION")
            .bind(db)
            .bind(table)
            .fetch_all(&mut *conn)
            .await?;
    let mut columns = vec![];
    let mut fields = vec![];
    let mut binary = vec![];
    for r in rows {
        let name: String = metadata_text(&r, 0)?;
        let dtype: String = metadata_text(&r, 2)?;
        let col = ident(&name)?;
        let bin = matches!(
            dtype.as_str(),
            "binary"
                | "varbinary"
                | "tinyblob"
                | "blob"
                | "mediumblob"
                | "longblob"
                | "bit"
                | "geometry"
        );
        binary.push(bin);
        fields.push(if bin {
            col
        } else {
            format!("CAST({col} AS CHAR CHARACTER SET utf8mb4)")
        });
        let extra: String = metadata_text(&r, 5)?;
        let writable = !readonly
            && kind == "table"
            && !bin
            && !extra.contains("VIRTUAL GENERATED")
            && !extra.contains("STORED GENERATED");
        columns.push(json!({"name":name,"type":metadata_text(&r, 1)?,"dataType":dtype,"nullable":metadata_text(&r, 3)?=="YES","defaultValue":optional_metadata_text(&r, 4)?,"extra":extra,"comment":metadata_text(&r, 6)?,"writable":writable}));
    }
    let keys:Vec<String> = sqlx::query("SELECT COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND INDEX_NAME='PRIMARY' ORDER BY SEQ_IN_INDEX")
            .bind(db)
            .bind(table)
            .try_map(first_text)
            .fetch_all(&mut *conn)
            .await?;
    if action == "schema" {
        let indexes:Vec<(String,Option<String>,Option<u64>)>=sqlx::query(
            "SELECT INDEX_NAME,COLUMN_NAME,CAST(SUB_PART AS UNSIGNED) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND NON_UNIQUE=0 AND INDEX_NAME<>'PRIMARY' ORDER BY INDEX_NAME,SEQ_IN_INDEX"
        )
            .bind(db)
            .bind(table)
            .try_map(|r| Ok((metadata_text(&r, 0)?, optional_metadata_text(&r, 1)?, r.try_get(2)?)))
            .fetch_all(&mut *conn)
            .await?;
        let unique: Vec<Vec<&str>> = indexes
            .chunk_by(|a, b| a.0 == b.0)
            .filter_map(|parts| {
                parts
                    .iter()
                    .map(|(_, col, prefix)| {
                        if prefix.is_none() {
                            col.as_deref()
                        } else {
                            None
                        }
                    })
                    .collect::<Option<Vec<_>>>()
            })
            .collect();
        return Ok(json!({"type":kind,"columns":columns,"primaryKey":keys,"uniqueKeys":unique}));
    }
    let key_indexes = keys
        .iter()
        .map(|key| {
            columns
                .iter()
                .position(|col| col["name"] == *key)
                .ok_or("主键缺失")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let can_key = !keys.is_empty() && key_indexes.iter().all(|&i| !binary[i]);
    if matches!(action, "insert" | "update" | "delete") {
        if readonly
            || kind != "table"
            || matches!(
                db,
                "mysql" | "information_schema" | "performance_schema" | "sys"
            )
        {
            return Err("禁止写入".into());
        }
        let mut names = Vec::new();
        let mut params = Vec::new();
        if action != "delete" {
            for field in body["values"].as_array().ok_or("缺少字段")? {
                let col = columns
                    .iter()
                    .find(|c| c["name"] == field["column"] && c["writable"] == true)
                    .ok_or("字段不可写")?;
                let name = field["column"].as_str().ok_or("字段名错误")?;
                let quoted = ident(name)?;
                if names.contains(&quoted) || action == "update" && keys.iter().any(|k| k == name) {
                    return Err("字段重复或尝试更新主键".into());
                }
                names.push(quoted);
                params.push(match field.get("value") {
                    Some(Value::String(v)) if v.len() <= 262144 => Some(v.as_str()),
                    Some(Value::Null) if col["nullable"] == true => None,
                    _ => return Err("无效的字段值".into()),
                });
            }
        }
        let sql = if action == "insert" {
            format!(
                "INSERT INTO {target} ({}) VALUES ({})",
                names.join(","),
                vec!["?"; names.len()].join(",")
            )
        } else {
            let values = body["key"].as_array().ok_or("缺少主键")?;
            if !can_key || values.len() != keys.len() {
                return Err("主键不匹配".into());
            }
            let mut clauses = Vec::new();
            for (k, v) in keys.iter().zip(values) {
                let value = v.as_str().ok_or("无效的主键")?;
                params.push(Some(value));
                clauses.push(format!(
                    "CAST({} AS CHAR CHARACTER SET utf8mb4) = BINARY ?",
                    ident(k)?
                ));
            }
            let predicate = clauses.join(" AND ");
            if action == "delete" {
                format!("DELETE FROM {target} WHERE {predicate} LIMIT 1")
            } else {
                if names.is_empty() {
                    return Err("未选择更新字段".into());
                }
                format!(
                    "UPDATE {target} SET {} WHERE {predicate} LIMIT 1",
                    names
                        .iter()
                        .map(|s| format!("{s}=?"))
                        .collect::<Vec<_>>()
                        .join(",")
                )
            }
        };
        let mut query = sqlx::query(&sql);
        for value in params {
            query = query.bind(value)
        }
        query.execute(&mut *conn).await?;
        return Ok(Value::Null);
    }
    let size = q
        .get("size")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(500)
        .clamp(1, 500);
    let page = q
        .get("page")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(1)
        .clamp(1, 10000);
    let mut sql = format!("SELECT {} FROM {target}", fields.join(","));
    let filter = q.get("filterColumn").zip(q.get("filter"));
    if let Some((col, _)) = filter {
        sql.push_str(&format!(" WHERE LOCATE(?,CAST({} AS CHAR))>0", ident(col)?))
    }
    if !keys.is_empty() {
        sql.push_str(&format!(
            " ORDER BY {}",
            keys.iter()
                .map(|k| ident(k))
                .collect::<Result<Vec<_>, _>>()?
                .join(",")
        ))
    }
    sql.push_str(&format!(" LIMIT {} OFFSET {}", size + 1, (page - 1) * size));
    let mut query = sqlx::query(&sql);
    if let Some((_, value)) = filter {
        query = query.bind(value)
    }
    let rows = query.fetch_all(&mut *conn).await?;
    let has_next = rows.len() > size;
    let mut result = vec![];
    for r in rows.iter().take(size) {
        let mut cells = vec![];
        for (i, bin) in binary.iter().enumerate() {
            let value = r.try_get_unchecked::<Option<Vec<u8>>, _>(i)?;
            cells.push(match value {
                None => Value::Null,
                Some(b) if *bin => json!({"kind":"binary","bytes":b.len().to_string()}),
                Some(b) => json!(String::from_utf8_lossy(&b)),
            });
        }
        let mut row = json!({"cells":cells});
        if can_key && !readonly && kind == "table" {
            row["key"] = json!(key_indexes.iter().map(|i| &cells[*i]).collect::<Vec<_>>());
        }
        result.push(row);
    }
    Ok(json!({"rows":result,"hasNext":has_next,"readOnly":readonly||kind!="table"}))
}
