use super::*;
use std::collections::HashSet;
#[derive(Default)]
pub(super) struct Edits {
    target: HashMap<String, String>,
    schema: Value,
    projection: Vec<usize>,
    rows: HashMap<String, Value>,
    texts: HashMap<String, String>,
}
fn token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
impl Edits {
    fn locator(&self, cells: &Value) -> Option<Vec<Value>> {
        let cols = self.schema["columns"].as_array()?;
        let by_name = |name: &Value, nullable: bool| {
            let i = self
                .projection
                .iter()
                .position(|p| cols[*p]["name"] == *name)?;
            let v = cells.get(i)?;
            (v.is_string() || nullable && v.is_null()).then(|| json!({"name":name,"value":v}))
        };
        let pk = self.schema["primaryKey"].as_array()?;
        if !pk.is_empty() {
            return pk.iter().map(|n| by_name(n, false)).collect();
        }
        for key in self.schema["uniqueKeys"].as_array()? {
            if let Some(fields) = key
                .as_array()?
                .iter()
                .map(|n| by_name(n, false))
                .collect::<Option<Vec<_>>>()
            {
                return Some(fields);
            }
        }
        cols.iter()
            .filter(|c| !c["extra"].as_str().unwrap_or("").contains(" GENERATED"))
            .map(|c| by_name(&c["name"], true))
            .collect()
    }
    pub(super) fn text(&self, key: &str) -> Result<Value, Error> {
        Ok(json!({"text":self.texts.get(key).ok_or("文本已过期")?}))
    }
    pub(super) fn preview_rows(&mut self, page: &mut Value) {
        if let Some(rows) = page["rows"].as_array_mut() {
            for row in rows {
                if let Some(cells) = row.as_array_mut() {
                    for cell in cells {
                        if cell.as_str().is_some_and(|s| s.len() > 4096) {
                            *cell = self.preview(cell)
                        }
                    }
                }
            }
        }
    }
    fn preview(&mut self, cell: &Value) -> Value {
        let Some(text) = cell.as_str().filter(|v| v.len() > 4096) else {
            return cell.clone();
        };
        let key = token();
        if self.texts.values().map(String::len).sum::<usize>() + text.len() > 24 * 1024 * 1024 {
            return cell.clone();
        }
        self.texts.insert(key.clone(), text.to_owned());
        json!({"kind":"truncated","text":text.chars().take(1024).collect::<String>(),"textId":key})
    }
}
fn literal(value: &Value) -> Result<String, Error> {
    if value.is_null() {
        return Ok("NULL".into());
    }
    let text = value
        .as_str()
        .filter(|v| v.len() <= 4 * 1024 * 1024)
        .ok_or("字段值过大或类型错误")?;
    if text.contains(['\\', char::from(0)]) {
        return Ok(format!(
            "CONVERT(X'{}' USING utf8mb4)",
            text.bytes().map(|b| format!("{b:02x}")).collect::<String>()
        ));
    }
    Ok(format!("'{}'", text.replace(char::from(39), "''")))
}
impl Session {
    pub(super) async fn browse(
        &mut self,
        cfg: &Value,
        q: &HashMap<String, String>,
        body: &Value,
    ) -> Result<Value, Error> {
        let mut page = mysql::run(&mut self.conn, cfg, "browse", q, body).await?;
        let schema = mysql::run(&mut self.conn, cfg, "schema", q, body).await?;
        self.edits = Edits {
            target: q.clone(),
            projection: (0..schema["columns"].as_array().ok_or("字段缺失")?.len()).collect(),
            schema,
            ..Default::default()
        };
        let mut bytes = 0;
        for row in page["rows"].as_array_mut().ok_or("读取行失败")? {
            let key = token();
            bytes += row.to_string().len();
            if bytes > 24 * 1024 * 1024 {
                return Err("结果过大，请减小分页条数".into());
            }
            if let Some(locator) = self.edits.locator(&row["cells"]) {
                self.edits
                    .rows
                    .insert(key.clone(), json!({"cells":row["cells"],"locator":locator}));
                row["editId"] = json!(key);
            }
            for cell in row["cells"].as_array_mut().unwrap() {
                if let Some(object) = cell.as_object_mut() {
                    object.remove("digest");
                }
                *cell = self.edits.preview(cell)
            }
        }
        Ok(page)
    }
    pub(super) async fn edit(
        &mut self,
        cfg: &Value,
        b: &Value,
        single: bool,
        manual: bool,
    ) -> Result<Value, Error> {
        if cfg["settings"]["readOnly"] == true {
            return Err("只读连接".into());
        }
        let input = if single {
            json!([{"editId":b["editId"],"changes":[{"column":b["column"],"value":b["value"]}]}])
        } else {
            b["rows"].clone()
        };
        let rows = input
            .as_array()
            .filter(|v| !v.is_empty() && v.len() <= 500)
            .ok_or("无效行数")?;
        let target = Self::validate_target(&mut self.conn, cfg, &self.edits, true).await?;
        let schema = &self.edits.schema;
        let mut ids = HashSet::new();
        let mut checks = Vec::new();
        let mut statements = vec![];
        let mut output = vec![];
        for row in rows {
            let id = row["editId"].as_str().ok_or("缺少编辑标识")?;
            if !ids.insert(id) {
                return Err("重复的编辑标识".into());
            }
            let old = self.edits.rows.get(id).ok_or("编辑标识已失效")?;
            let mut fields = Vec::new();
            let mut filters = Vec::new();
            let mut seen = HashSet::new();
            let mut cells = vec![];
            let locator = old["locator"]
                .as_array()
                .filter(|v| !v.is_empty())
                .ok_or("无法定位记录")?;
            for field in locator {
                let name = ident(field["name"].as_str().ok_or("字段名错误")?)?;
                let value = literal(&field["value"])?;
                // Keep the indexed lookup alongside the exact byte comparison.
                filters.push(format!("{name} <=> {value} AND BINARY CAST({name} AS CHAR CHARACTER SET utf8mb4) <=> BINARY {value}"));
            }
            checks.push(format!(
                "SELECT 1 FROM {target} WHERE {} LIMIT 2 FOR UPDATE",
                filters.join(" AND ")
            ));
            for change in row["changes"]
                .as_array()
                .filter(|v| !v.is_empty())
                .ok_or("缺少修改内容")?
            {
                let i = change["column"].as_u64().ok_or("列索引错误")? as usize;
                let pos = self.edits.projection.get(i).ok_or("无效的字段索引")?;
                let col = &schema["columns"][*pos];
                let value = change.get("value").ok_or("缺少新值")?;
                if !seen.insert(i)
                    || col["writable"] != true
                    || col["name"].is_null()
                    || value.is_null() && col["nullable"] != true
                {
                    return Err("字段重复或不允许修改".into());
                }
                let name = ident(col["name"].as_str().ok_or("字段名无效")?)?;
                fields.push(format!("{name}={}", literal(value)?));
                filters.push(format!(
                    "BINARY CAST({name} AS CHAR CHARACTER SET utf8mb4) <=> BINARY {}",
                    literal(&old["cells"][i])?
                ));
                cells.push(json!({"column":i,"cell":value}));
            }
            statements.push(format!(
                "UPDATE {target} SET {} WHERE {} LIMIT 1",
                fields.join(", "),
                filters.join(" AND ")
            ));
            output.push(json!({"editId":id,"changes":cells}))
        }
        if b["apply"] != true {
            return Ok(json!({"sql":statements.join(";\n")}));
        }
        // SET autocommit=0 can open a transaction outside the manual-mode UI.
        // START TRANSACTION would implicitly commit earlier writes in that case.
        let autocommit = Self::writable_autocommit(&mut self.conn).await?;
        let existing = self.pending || manual || !autocommit;
        let save = format!("nt_{}", token());
        let begin = if existing {
            format!("SAVEPOINT {save}")
        } else {
            "START TRANSACTION".into()
        };
        self.conn.execute(begin.as_str()).await?;
        for (stmt, check) in statements.into_iter().zip(checks) {
            // Lock and count candidates before UPDATE. An unkeyed duplicate
            // must roll the whole batch back, never silently update one row.
            let found = sqlx::query(&check)
                .persistent(false)
                .fetch_all(&mut self.conn)
                .await;
            if !found.as_ref().is_ok_and(|rows| rows.len() == 1) {
                let undo = if existing {
                    format!("ROLLBACK TO SAVEPOINT {save}")
                } else {
                    "ROLLBACK".into()
                };
                self.conn.execute(undo.as_str()).await?;
                return Err("原记录已变化或无法唯一定位，请刷新".into());
            }
            // A prepared statement disallows multiple statements even if the SQL mode changes.
            let result = sqlx::query(&stmt)
                .persistent(false)
                .execute(&mut self.conn)
                .await;
            if !result.as_ref().is_ok_and(|r| r.rows_affected() == 1) {
                let undo = if existing {
                    format!("ROLLBACK TO SAVEPOINT {save}")
                } else {
                    "ROLLBACK".into()
                };
                self.conn.execute(undo.as_str()).await?;
                return Err(result
                    .err()
                    .map_or_else(|| "记录已变化，请刷新".into(), |e| e.to_string())
                    .into());
            }
        }
        let finish = if existing {
            format!("RELEASE SAVEPOINT {save}")
        } else {
            "COMMIT".into()
        };
        self.conn.execute(finish.as_str()).await?;
        self.pending = existing;
        for id in ids {
            self.edits.rows.remove(id);
        }
        Ok(if single {
            json!({"cell":output[0]["changes"][0]["cell"],"pendingTransaction":existing})
        } else {
            json!({"rows":output,"pendingTransaction":existing})
        })
    }
}

// Never infer an update target from the result's column labels alone.
impl Session {
    async fn writable_autocommit(conn: &mut MySqlConnection) -> Result<bool, Error> {
        let (readonly,auto):(i64,i64)=sqlx::query_as(
            "SELECT CAST(@@SESSION.transaction_read_only AS SIGNED), CAST(@@SESSION.autocommit AS SIGNED)"
        ).fetch_one(conn).await?;
        if readonly != 0 {
            return Err("只读事务".into());
        }
        Ok(auto != 0)
    }
    async fn validate_target(
        conn: &mut MySqlConnection,
        cfg: &Value,
        edits: &Edits,
        require_transactional: bool,
    ) -> Result<String, Error> {
        let q = &edits.target;
        let db = q.get("database").ok_or("编辑会话已过期")?;
        if matches!(
            db.to_ascii_lowercase().as_str(),
            "mysql" | "sys" | "information_schema" | "performance_schema"
        ) {
            return Err("禁止修改系统表".into());
        }
        let table = q.get("table").ok_or("缺少表")?;
        let target = format!("{}.{}", ident(db)?, ident(table)?);
        Self::persistent(conn, &target).await?;
        let schema = mysql::run(&mut *conn, cfg, "schema", q, &Value::Null).await?;
        if schema != edits.schema {
            return Err("表结构已变化，请刷新".into());
        }
        if !require_transactional {
            return Ok(target);
        }
        let engine: String = sqlx::query(
            "SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?",
        )
        .bind(db)
        .bind(table)
        .try_map(mysql::first_text)
        .fetch_one(&mut *conn)
        .await?;
        if !engine.eq_ignore_ascii_case("innodb") {
            return Err("结果编辑需要 InnoDB 表".into());
        }

        Ok(target)
    }
    async fn persistent(conn: &mut MySqlConnection, target: &str) -> Result<(), Error> {
        let ddl: String = sqlx::query(&format!("SHOW CREATE TABLE {target}"))
            .persistent(false)
            .fetch_one(conn)
            .await?
            .try_get_unchecked(1)?;
        if !ddl.starts_with("CREATE TABLE ") {
            return Err("仅支持持久表".into());
        }
        Ok(())
    }

    pub(super) fn result_text(&self, key: &str) -> Result<Value, Error> {
        self.result_edits
            .values()
            .find_map(|e| e.text(key).ok())
            .map_or_else(|| self.edits.text(key), Ok)
    }
    // Keep validation and mutation atomic without starting a new transaction.
    pub(super) async fn mutate_row(
        &mut self,
        cfg: &Value,
        b: &Value,
        manual: bool,
        op: &str,
        q: &HashMap<String, String>,
    ) -> Result<Value, Error> {
        if cfg["settings"]["readOnly"] == true {
            return Err("只读连接".into());
        }
        let id = b["editId"].as_str().ok_or("缺少编辑标识")?;
        let table = op != "query/delete-row";
        let edits = if table {
            if ["database", "table"]
                .iter()
                .any(|k| self.edits.target.get(*k) != q.get(*k))
            {
                return Err("目标表已变化，请刷新".into());
            }
            &mut self.edits
        } else {
            self.result_edits
                .values_mut()
                .find(|e| e.rows.contains_key(id))
                .ok_or("查询行已过期，请刷新")?
        };
        let old = edits.rows.get(id).ok_or("记录已过期，请刷新")?;
        let locator = old["locator"].as_array().ok_or("缺少行定位信息")?;
        let keys = edits.schema["primaryKey"]
            .as_array()
            .filter(|pk| !pk.is_empty() && pk.len() == locator.len())
            .ok_or("操作需要完整主键")?;
        let mut filters = Vec::new();
        let (names, mut values) = if op == "update" {
            let columns = edits.schema["columns"].as_array().ok_or("缺少字段")?;
            let fields = mysql::write_fields(b, columns, keys)?;
            if fields.0.is_empty() {
                return Err("未选择更新字段".into());
            }
            fields
        } else {
            (vec![], vec![])
        };
        for (index, (key, field)) in keys.iter().zip(locator).enumerate() {
            if table
                && b["key"]
                    .as_array()
                    .is_none_or(|key| key.len() != keys.len() || key[index] != field["value"])
            {
                return Err("主键不匹配".into());
            }
            if key != &field["name"] || !field["value"].is_string() {
                return Err("主键不完整".into());
            }
            let name = ident(key.as_str().ok_or("主键名无效")?)?;
            let value = field["value"].as_str();
            values.extend([value, value]);
            filters.push(format!(
                "{name} = ? AND BINARY CAST({name} AS CHAR CHARACTER SET utf8mb4) = BINARY ?"
            ));
        }
        // Reject stale visible values as well as missing rows.
        for (index, pos) in edits.projection.iter().enumerate() {
            let col = &edits.schema["columns"][*pos];
            let cell = &old["cells"][index];
            if keys.contains(&col["name"]) || (cell.is_object() && !table) {
                continue;
            }
            let name = ident(col["name"].as_str().ok_or("字段名无效")?)?;
            if cell.is_object() {
                values.push(Some(cell["digest"].as_str().ok_or("二进制快照已过期")?));
                filters.push(format!("SHA2({name},256) = ?"));
                continue;
            }
            values.push(cell.as_str());
            filters.push(format!(
                "BINARY CAST({name} AS CHAR CHARACTER SET utf8mb4) <=> BINARY ?"
            ));
        }
        let target = Self::validate_target(&mut self.conn, cfg, edits, !table || manual).await?;
        let autocommit = Self::writable_autocommit(&mut self.conn).await?;
        let statement = if op == "update" {
            let assignments = names
                .iter()
                .map(|n| format!("{n}=?"))
                .collect::<Vec<_>>()
                .join(",");
            format!("UPDATE {target} SET {assignments}")
        } else {
            format!("DELETE FROM {target}")
        };
        let sql = format!("{statement} WHERE {} LIMIT 1", filters.join(" AND "));
        let mut query = sqlx::query(&sql).persistent(false);
        for value in values {
            query = query.bind(value);
        }
        let result = query.execute(&mut self.conn).await?;
        if result.rows_affected() != 1 {
            return Err("原记录已变化，请刷新".into());
        }
        edits.rows.remove(id);
        self.pending |= manual || !autocommit;
        if table {
            return Ok(Value::Null);
        }
        Ok(json!({"pendingTransaction":self.pending}))
    }
    pub(super) async fn edit_result(
        &mut self,
        cfg: &Value,
        b: &Value,
        single: bool,
        manual: bool,
    ) -> Result<Value, Error> {
        let id = if single {
            &b["editId"]
        } else {
            &b["rows"][0]["editId"]
        };
        let id = id.as_str().ok_or("缺少编辑标识")?;
        let Some(index) = self
            .result_edits
            .iter()
            .find_map(|(i, e)| e.rows.contains_key(id).then_some(*i))
        else {
            return self.edit(cfg, b, single, manual).await;
        };
        let mut slot = self.result_edits.remove(&index).unwrap();
        std::mem::swap(&mut self.edits, &mut slot);
        let result = self.edit(cfg, b, single, manual).await;
        std::mem::swap(&mut self.edits, &mut slot);
        self.result_edits.insert(index, slot);
        result
    }
    pub(super) async fn prepare_result(
        &mut self,
        cfg: &Value,
        index: usize,
        stmt: &Value,
        page: &mut Value,
    ) {
        // Keep pages from different result tabs independent. A refresh only
        // replaces the handles belonging to this result.
        let previous = std::mem::take(&mut self.edits);
        let _ = self.query_edits(cfg, stmt, page).await;
        self.edits.preview_rows(page);
        self.result_edits
            .insert(index, std::mem::replace(&mut self.edits, previous));
    }
    async fn query_edits(
        &mut self,
        cfg: &Value,
        stmt: &Value,
        page: &mut Value,
    ) -> Result<(), Error> {
        let source = &stmt["rowSource"];
        let Some(table) = source["table"].as_str() else {
            return Ok(());
        };
        if page["error"].is_string() {
            return Ok(());
        }
        let (current,mode,readonly):(Option<String>,String,i64)=sqlx::query(
            "SELECT DATABASE(), CAST(@@SESSION.sql_mode AS CHAR), CAST(@@SESSION.transaction_read_only AS SIGNED)"
        )
            .try_map(|r| Ok((mysql::optional_metadata_text(&r,0)?,mysql::metadata_text(&r,1)?,r.try_get(2)?)))
            .fetch_one(&mut self.conn)
            .await?;
        if mode
            .split(',')
            .any(|m| matches!(m, "ANSI_QUOTES" | "NO_BACKSLASH_ESCAPES"))
        {
            return Ok(());
        }
        let db = source["database"]
            .as_str()
            .or(current.as_deref())
            .ok_or("未选择数据库")?
            .to_owned();
        if matches!(
            db.to_ascii_lowercase().as_str(),
            "mysql" | "sys" | "information_schema" | "performance_schema"
        ) {
            return Ok(());
        }
        let table = table.to_owned();
        let target = format!("{}.{}", ident(&db)?, ident(&table)?);
        let q = HashMap::from([("database".into(), db), ("table".into(), table)]);
        let schema = mysql::run(&mut self.conn, cfg, "schema", &q, &Value::Null).await?;
        let columns = schema["columns"].as_array().ok_or("缺少字段")?;
        if schema["type"] != "table" {
            return Ok(());
        }
        let mut projection = vec![];
        for name in source["columns"].as_array().ok_or("缺少查询字段")? {
            if name == "*" {
                projection.extend(0..columns.len())
            } else {
                projection.push(
                    columns
                        .iter()
                        .position(|c| c["name"] == *name)
                        .ok_or("无法确认字段")?,
                )
            }
        }
        if projection.len() != page["columns"].as_array().map_or(0, Vec::len)
            || projection.iter().collect::<HashSet<_>>().len() != projection.len()
        {
            return Ok(());
        }
        Self::persistent(&mut self.conn, &target).await?;
        let projected: Vec<_> = projection.iter().map(|i| &columns[*i]).collect();
        page["rowSource"] = json!({"database":q["database"],"table":q["table"],"schema":{"type":"table","columns":projected,"primaryKey":schema["primaryKey"]}});
        if readonly != 0 || cfg["settings"]["readOnly"] == true || page["truncated"] == true {
            return Ok(());
        }
        let mut types = json!({});
        let mut editable = vec![];
        for (i, pos) in projection.iter().enumerate() {
            let c = &columns[*pos];
            if c["writable"] == true {
                editable.push(i);
                types[i.to_string()] =
                    json!({"type":c["type"],"dataType":c["dataType"],"nullable":c["nullable"]});
            }
        }
        if editable.is_empty() {
            return Ok(());
        }
        let mut edits = Edits {
            target: q,
            projection,
            schema,
            ..Default::default()
        };
        let mut ids = vec![];
        for cells in page["rows"].as_array().ok_or("缺少结果")? {
            let Some(locator) = edits.locator(cells) else {
                ids.push(Value::Null);
                continue;
            };
            let id = token();
            edits
                .rows
                .insert(id.clone(), json!({"locator":locator,"cells":cells}));
            ids.push(json!(id));
        }
        if edits.rows.is_empty() {
            return Ok(());
        }
        self.edits = edits;
        page["editIds"] = json!(ids);
        page["editableColumns"] = json!(editable);
        page["editColumnTypes"] = types;
        page["readOnly"] = json!(false);
        Ok(())
    }
}
