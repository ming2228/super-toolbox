use super::sql;
use futures_util::TryStreamExt;
use crate::http::mysql;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sqlx::{Column, Connection, Executor, MySqlConnection, PgConnection, Row, TypeInfo, ValueRef};
use std::{cell::RefCell, collections::HashMap, time::Duration};
#[path = "mysql_async.rs"]
mod mysql_async;
enum Db {
    Pending(mysql_async::Pending),
    Sqlite(rusqlite::Connection),
    Mysql(MySqlConnection),
    Postgres(PgConnection),
}
#[derive(Default)]
pub(super) struct Databases(RefCell<HashMap<String, Db>>);
type Error = Box<dyn std::error::Error>;
impl Databases {
    pub(super) fn call(&self, op: &str, raw: &str) -> Result<Value, String> {
        tokio::runtime::Handle::current().block_on(async {
            tokio::time::timeout(Duration::from_secs(30), self.run(op, raw))
                .await
                .map_err(|_| "数据库操作超时".to_string())?
                .map_err(|e| e.to_string())
        })
    }
    async fn run(&self, op: &str, raw: &str) -> Result<Value, Error> {
        let v: Value = serde_json::from_str(raw)?;
        if op.starts_with("mysql") {
            return mysql_async::dispatch(&mut self.0.borrow_mut(), op, v);
        }
        if op == "open" {
            if self.0.borrow().len() >= 32 {
                return Err("数据库连接过多".into());
            }
            let db = match v["dialect"].as_str() {
                Some("sqlite") => {
                    let db = rusqlite::Connection::open_with_flags(
                        v["path"].as_str().ok_or("无效路径")?,
                        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                    )?;
                    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
                    Db::Sqlite(db)
                }
                Some("pgsql") => {
                    let options = sqlx::postgres::PgConnectOptions::new()
                        .host(v["host"].as_str().unwrap_or("localhost"))
                        .port(u16::try_from(v["port"].as_u64().unwrap_or(5432))?)
                        .username(v["user"].as_str().unwrap_or_default())
                        .password(v["password"].as_str().unwrap_or_default())
                        .database(v["database"].as_str().unwrap_or_default());
                    Db::Postgres(PgConnection::connect_with(&options).await?)
                }
                _ => {
                    let mut conn = mysql::connect(&v).await.map_err(|e| e.to_string())?;
                    if let Some(db) = v["database"].as_str().filter(|s| !s.is_empty()) {
                        let name = mysql::ident(db).map_err(|e| e.to_string())?;
                        conn.execute(format!("USE {name}").as_str()).await?;
                    }
                    Db::Mysql(conn)
                }
            };
            let id = uuid::Uuid::new_v4().to_string();
            self.0.borrow_mut().insert(id.clone(), db);
            return Ok(json!(id));
        }
        let id = v["id"].as_str().ok_or("无效连接")?;
        let mut db = self.0.borrow_mut().remove(id).ok_or("数据库连接已释放")?;
        if op == "close" {
            return Ok(Value::Null);
        }
        let statement = v["sql"].as_str().ok_or("无效语句")?;
        let args = v["params"].as_array().ok_or("无效参数")?;
        let result = match &mut db {
            Db::Pending(_) => return Err("查询尚未结束".into()),
            Db::Sqlite(conn) => sql::execute(conn, "all", statement, &v["params"].to_string())
                .map_err(|e| -> Error { e.into() }),
            Db::Mysql(conn) => query_mysql(conn, statement, args, v["cacheBytes"].as_u64()).await,
            Db::Postgres(conn) => query_pg(conn, statement, args).await,
        };
        self.0.borrow_mut().insert(id.to_owned(), db);
        result
    }
}
async fn query_pg(conn: &mut PgConnection, sql: &str, args: &[Value]) -> Result<Value, Error> {
    let mut q = sqlx::query(sql);
    for param in args {
        q = q.bind(param.as_str().ok_or("无效 PostgreSQL 参数")?);
    }
    let mut rows = vec![];
    for row in q.fetch_all(conn).await? {
        let mut obj = json!({});
        for (i, col) in row.columns().iter().enumerate() {
            obj[col.name()] = match col.type_info().name() {
                "INT4" => json!(row.try_get_unchecked::<Option<i32>, _>(i)?),
                _ => json!(row.try_get_unchecked::<Option<String>, _>(i)?),
            };
        }
        rows.push(obj);
    }
    Ok(json!(rows))
}
async fn query_mysql(
    conn: &mut MySqlConnection,
    sql: &str,
    args: &[Value],
    cache_bytes: Option<u64>,
) -> Result<Value, Error> {
    let mut q = sqlx::query(sql);
    for param in args {
        q = match param {
            Value::String(s) => q.bind(s),
            Value::Number(n) => q.bind(n.as_i64().ok_or("无效数值")?),
            Value::Null => q.bind(None::<String>),
            Value::Object(_) if param["$binary"].is_string() => {
                q.bind(STANDARD.decode(param["$binary"].as_str().unwrap())?)
            }
            _ => return Err("无效的 MySQL 参数".into()),
        };
    }
    let command = sql
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    if !matches!(
        command.as_str(),
        "SHOW" | "SELECT" | "DESC" | "DESCRIBE" | "WITH"
    ) {
        let result = if args.is_empty() {
            conn.execute(sql).await?
        } else {
            q.execute(conn).await?
        };
        return Ok(json!([{"affectedRows":result.rows_affected()},[]]));
    }
    // Internal metadata readers expect text. User result sets must preserve
    // bytes regardless of SQL keywords in literals, aliases or comments.
    let metadata_text = cache_bytes.is_none()
        && (command == "SHOW" || sql.to_ascii_uppercase().contains("INFORMATION_SCHEMA"));
    let description = conn.describe(sql).await?;
    // Preserve positional values for duplicate labels while keeping named
    // access for existing metadata and authorization queries.
    let mut fields = mysql_fields(description.columns());
    let mut rows = vec![];
    // Drain the wire stream for session reuse, but bound what the MCP VM
    // receives. Authorization and metadata queries must never see partial rows.
    let mut stream = q.fetch(conn);
    // Charge only positional row JSON, once, against the remaining batch budget.
    let mut remaining = cache_bytes.unwrap_or(0).min(4 * 1024 * 1024) as usize;
    let mut truncated = false;
    while let Some(row) = stream.try_next().await? {
        if truncated {
            continue;
        }
        let mut cells = Vec::with_capacity(row.columns().len());
        // SHOW CREATE TABLE may describe a different column set before MySQL
        // resolves whether the object is a table or a view.
        if metadata_text && command == "SHOW" && rows.is_empty() {
            fields = mysql_fields(row.columns());
        }
        if row.columns().len() != fields.len() {
            return Err("结果字段发生变化".into());
        }
        for (i, col) in row.columns().iter().enumerate() {
            if row.try_get_raw(i)?.is_null() {
                cells.push(Value::Null);
                continue;
            }
            let kind = col.type_info().name();
            let bytes = || row.try_get_unchecked::<Vec<u8>, _>(i);
            cells.push(match kind {
                "BOOLEAN" | "SMALLINT" | "INT" | "TINYINT" | "MEDIUMINT" | "BIGINT" => {
                    json!(row.try_get_unchecked::<i64, _>(i)?.to_string())
                }
                "YEAR" => json!(row.try_get_unchecked::<u16, _>(i)?.to_string()),
                k if k.ends_with(" UNSIGNED") => {
                    json!(row.try_get_unchecked::<u64, _>(i)?.to_string())
                }
                "DOUBLE" => json!(row.try_get_unchecked::<f64, _>(i)?.to_string()),
                "FLOAT" => json!(row.try_get_unchecked::<f32, _>(i)?.to_string()),
                "DATE" => json!(row.try_get_unchecked::<time::Date, _>(i)?.to_string()),
                "TIME" => json!(row
                    .try_get_unchecked::<sqlx_mysql::types::MySqlTime, _>(i)?
                    .to_string()),
                "TIMESTAMP" | "DATETIME" => json!(row
                    .try_get_unchecked::<time::PrimitiveDateTime, _>(i)?
                    .to_string()),
                "BINARY" | "VARBINARY" | "BIT" | "GEOMETRY" | "TINYBLOB" | "BLOB"
                | "MEDIUMBLOB" | "LONGBLOB" if !metadata_text =>
                {
                    json!({"$binary":STANDARD.encode(bytes()?)})
                }
                _ => json!(String::from_utf8(bytes()?)?),
            });
        }
        if cache_bytes.is_some() {
            let size = serde_json::to_vec(&cells)?.len();
            if size > remaining {
                truncated = true;
                remaining = 0;
                continue;
            }
            remaining -= size;
            rows.push(Value::Array(cells));
        } else {
            let mut obj = json!({});
            for (field, cell) in fields.iter().zip(cells) {
                obj[field["key"].as_str().ok_or("结果字段发生变化")?] = cell;
            }
            rows.push(obj);
        }
    }
    Ok(Value::Array(vec![Value::Array(rows), Value::Array(fields), Value::Bool(truncated), json!(remaining)]))
}


fn mysql_fields(columns: &[sqlx::mysql::MySqlColumn]) -> Vec<Value> {
    let mut used = std::collections::HashSet::new();
    columns.iter().enumerate()
        .map(|(i, c)| {
            let mut key = c.name().to_owned();
            if !used.insert(key.clone()) {
                key = format!("\0column{i}");
                while columns.iter().any(|other| other.name() == key) {
                    key.push('_');
                }
            }
            json!({"name":c.name(),"key":key,"type":crate::http::workbench::query_data_type(c.type_info().name())})
        })
        .collect()
}
