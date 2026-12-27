// User values are bound, SQL identifiers are quoted separately.
#[cfg(unix)]
mod transport;

use futures_util::TryStreamExt;
use serde_json::{json, Value};
use sqlx::{
    mysql::{MySqlConnectOptions, MySqlRow, MySqlSslMode},
    Connection, MySqlConnection, Row,
};
use std::collections::{HashMap, HashSet};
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

pub(crate) async fn identity(conn: &mut MySqlConnection) -> Result<(u64, String), Error> {
    let text = sqlx::query(
        "SELECT CONCAT(CONNECTION_ID(), ':', @@server_id, ':', @@hostname, ':', @@port)",
    )
    .try_map(first_text)
    .fetch_one(conn)
    .await?;
    let (id, server) = text.split_once(':').ok_or("无法确认 MySQL 会话")?;
    Ok((id.parse()?, server.to_owned()))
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
const TABLE_METADATA: &str = "SELECT TABLE_SCHEMA,TABLE_NAME,CAST(TABLE_TYPE AS CHAR CHARACTER SET utf8mb4) FROM information_schema.TABLES";

async fn catalog_tables(
    conn: &mut MySqlConnection,
    databases: &[String],
    restricted: bool,
) -> Result<Value, Error> {
    let mut tables = serde_json::Map::new();
    if databases.is_empty() {
        return Ok(Value::Object(tables));
    }
    let mut sql = sqlx::QueryBuilder::<sqlx::MySql>::new(TABLE_METADATA);
    if restricted {
        sql.push(" WHERE TABLE_SCHEMA IN (");
        let mut list = sql.separated(",");
        for database in databases {
            list.push_bind(database);
        }
        sql.push(")");
    }
    sql.push(" ORDER BY TABLE_SCHEMA,TABLE_NAME");
    // Recheck exact names, even if the server compares schema names case-insensitively.
    let visible: HashSet<_> = databases.iter().map(String::as_str).collect();
    let mut rows = sql.build().fetch(conn);
    while let Some(row) = rows.try_next().await? {
        let database = metadata_text(&row, 0)?;
        if !visible.contains(database.as_str()) {
            continue;
        }
        let name = metadata_text(&row, 1)?;
        let kind = metadata_text(&row, 2)?;
        let group = tables
            .entry(database)
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Value::Array(items) = group {
            items.push(json!({"name":name,"type":if kind=="VIEW"{"view"}else{"table"}}));
        }
    }
    Ok(Value::Object(tables))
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
    if matches!(action, "test" | "databases" | "search" | "catalog") {
        let mut databases: Vec<String> = sqlx::query("SHOW DATABASES")
            .try_map(first_text)
            .fetch_all(&mut *conn)
            .await?;
        databases.retain(|v| permitted(v));
        if action != "search" {
            let version: String = sqlx::query("SELECT VERSION()")
                .try_map(first_text)
                .fetch_one(&mut *conn)
                .await?;
            let mut result = json!({"version":version,"databases":databases});
            if action == "catalog" {
                result["tables"] =
                    catalog_tables(conn, &databases, cfg["settings"]["databases"].is_array())
                        .await?;
            }
            return Ok(result);
        }
        let term = q.get("q").ok_or("缺少搜索词")?.trim().to_lowercase();
        if term.is_empty() || databases.is_empty() {
            return Ok(json!({"databases":[],"matches":[]}));
        }
        // Match the tree's databaseNameMatcher. A query of only underscores stays literal.
        let compact = term.replace('_', "");
        let mut sql = sqlx::QueryBuilder::<sqlx::MySql>::new(TABLE_METADATA);
        sql.push(" WHERE LOCATE(");
        if compact.is_empty() {
            sql.push_bind(&term).push(",LOWER(TABLE_NAME))>0");
        } else {
            sql.push_bind(&compact)
                .push(",REPLACE(LOWER(TABLE_NAME),'_',''))>0");
        }
        // Apply the configured visibility before the result limit.
        if cfg["settings"]["databases"].is_array() {
            sql.push(" AND TABLE_SCHEMA IN (");
            let mut list = sql.separated(",");
            for database in &databases {
                list.push_bind(database);
            }
            sql.push(")");
        }
        sql.push(" LIMIT 1000");
        let rows = sql.build().fetch_all(&mut *conn).await?;
        let mut parents = HashSet::new();
        let mut matches = Vec::new();
        for row in rows {
            let database = metadata_text(&row, 0)?;
            if !permitted(&database) {
                continue;
            }
            let name = metadata_text(&row, 1)?;
            let kind = metadata_text(&row, 2)?;
            matches.push(json!({
                "database": database,
                "name": name,
                "type": if kind == "VIEW" { "view" } else { "table" }
            }));
            parents.insert(database);
        }
        let matches_name = |db: &str| {
            if compact.is_empty() {
                db.contains(&term)
            } else {
                db.to_lowercase().replace('_', "").contains(&compact)
            }
        };
        databases.retain(|db| parents.contains(db) || matches_name(db));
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
    if action == "insert" {
        if readonly
            || kind != "table"
            || matches!(
                db,
                "mysql" | "information_schema" | "performance_schema" | "sys"
            )
        {
            return Err("禁止写入".into());
        }
        let (names, params) = write_fields(body, &columns, &[])?;
        let sql = format!(
            "INSERT INTO {target} ({}) VALUES ({})",
            names.join(","),
            vec!["?"; names.len()].join(",")
        );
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
    let mut source = format!("FROM {target}");
    let filter = q.get("filterColumn").zip(q.get("filter"));
    if let Some((col, _)) = filter {
        source.push_str(&format!(" WHERE LOCATE(?,CAST({} AS CHAR))>0", ident(col)?))
    }
    let mut sql = format!("SELECT {} {source}", fields.join(","));
    if !keys.is_empty() {
        sql.push_str(&format!(
            " ORDER BY {}",
            keys.iter()
                .map(|k| ident(k))
                .collect::<Result<Vec<_>, _>>()?
                .join(",")
        ))
    }
    // Exports use the same projection, bound filter and primary-key order, without the preview page.
    if action == "export" {
        let names: Vec<_> = columns.iter().map(|c| &c["name"]).collect();
        let types: Vec<_> = columns.iter().map(|c| &c["dataType"]).collect();
        // The count needs the same filter but no projected casts or primary-key sort.
        return Ok(
            json!({"sql":sql,"countSource":format!("SELECT 1 {source}"),"columns":names,"types":types,"binary":binary}),
        );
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
                Some(b) if *bin => {
                    let mut cell = json!({"kind":"binary","bytes":b.len().to_string()});
                    if action == "browse" {
                        let hash = ring::digest::digest(&ring::digest::SHA256, &b);
                        cell["digest"] = json!(hash
                            .as_ref()
                            .iter()
                            .map(|byte| format!("{byte:02x}"))
                            .collect::<String>());
                    }
                    cell
                }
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

pub(super) fn write_fields<'a>(
    body: &'a Value,
    columns: &[Value],
    keys: &[Value],
) -> Result<(Vec<String>, Vec<Option<&'a str>>), Error> {
    let mut names = Vec::new();
    let mut params = Vec::new();
    for field in body["values"].as_array().ok_or("缺少字段")? {
        let col = columns
            .iter()
            .find(|c| c["name"] == field["column"] && c["writable"] == true)
            .ok_or("字段不可写")?;
        let name = field["column"].as_str().ok_or("字段名错误")?;
        let quoted = ident(name)?;
        if names.contains(&quoted) || keys.iter().any(|k| k == name) {
            return Err("字段重复或尝试更新主键".into());
        }
        names.push(quoted);
        params.push(match field.get("value") {
            Some(Value::String(v)) if v.len() <= 262144 => Some(v.as_str()),
            Some(Value::Null) if col["nullable"] == true => None,
            _ => return Err("无效的字段值".into()),
        });
    }

    Ok((names, params))
}
