use super::*;
use crate::storage::Storage;

impl Workbench {
    pub(crate) async fn metadata(
        &self,
        store: &Storage,
        cfg: &Value,
        action: &str,
        input: &Value,
        shares: &[Value],
    ) -> Result<Value, Error> {
        let sid = input["session"].as_str().ok_or("缺少会话")?;
        let key = (
            cfg["id"].as_str().ok_or("连接无效")?.to_owned(),
            sid.to_owned(),
        );
        let slot = self.0.lock().unwrap().get(&key).cloned();
        let Some(slot) = slot else {
            if input["sourceSession"].is_string() || input["temporary"] == "true" {
                return Err("临时表会话已过期".into());
            }
            return Ok(store
                .call(json!({"shares":shares,"op":"editorFallback","id":key.0,"action":action,"body":input}))
                .await?);
        };
        let mut guard = slot.try_lock().map_err(|_| "会话忙碌中")?;
        let session = guard.as_mut().ok_or("查询会话已关闭")?;
        if session.fingerprint
            != ring::digest::digest(&ring::digest::SHA256, &serde_json::to_vec(cfg)?).as_ref()
            || input["sourceSession"]
                .as_str()
                .is_some_and(|s| s != session.source)
        {
            return Err("查询会话已变化".into());
        }
        let (database,mode,case_mode):(Option<String>,String,i64)=sqlx::query(
            "SELECT DATABASE(), CAST(@@SESSION.sql_mode AS CHAR), CAST(@@lower_case_table_names AS SIGNED)"
        )
            .try_map(|r| Ok((mysql::optional_metadata_text(&r,0)?,mysql::metadata_text(&r,1)?,r.try_get(2)?)))
            .fetch_one(&mut session.conn)
            .await?;
        let mut plan=store.call(json!({"op":"sessionReference","body":{"action":action,"input":input,"mode":mode,"caseMode":case_mode}})).await?;
        if plan["response"]["code"] != 200 {
            return Ok(plan);
        }
        let plan = plan["response"]["result"].take();
        let targets = plan["targets"]
            .as_array()
            .filter(|t| t.len() <= 64)
            .ok_or("引用表过多")?;
        let mut results = vec![];
        for target in targets {
            let db = target["database"]
                .as_str()
                .or(input["database"].as_str())
                .or(database.as_deref())
                .ok_or("请先选择数据库")?;
            if cfg["settings"]["databases"]
                .as_array()
                .is_some_and(|v| !v.iter().any(|n| n == db))
            {
                return Err("未选择该数据库".into());
            }
            let table = target["table"].as_str().ok_or("表无效")?;
            let result = session.metadata(db, table, &key.0, input).await;
            results.push(result.unwrap_or_else(|e| json!({"error":e.to_string()})));
        }
        session.last = Instant::now();
        Ok(store.call(json!({"op":"sessionDefinition","body":{"action":action,"input":input,"ref":plan["ref"],"results":results}})).await?)
    }
}

impl Session {
    async fn metadata(
        &mut self,
        db: &str,
        table: &str,
        id: &str,
        input: &Value,
    ) -> Result<Value, Error> {
        let target = format!("{}.{}", ident(db)?, ident(table)?);
        let ddl = sqlx::query(&format!("SHOW CREATE TABLE {target}"))
            .persistent(false)
            .fetch_one(&mut self.conn)
            .await?;
        let sql: String = ddl.try_get_unchecked(1)?;
        let kind = if sql.starts_with("CREATE TEMPORARY TABLE ") {
            "temporary"
        } else if ddl.columns()[1].name() == "Create View" {
            "view"
        } else {
            "table"
        };
        if kind != "temporary"
            && (input["temporary"] == "true" || input["sourceSession"].is_string())
        {
            return Err("临时表已失效".into());
        }
        let mut definition =
            json!({"target":{"database":db,"table":table,"connectionId":id},"kind":kind,"sql":sql});
        if kind == "temporary" {
            definition["sourceSession"] = json!(self.source)
        }
        let mut columns = vec![];
        for r in sqlx::query(&format!("SHOW FULL COLUMNS FROM {target}"))
            .persistent(false)
            .fetch_all(&mut self.conn)
            .await?
        {
            let get = |name: &str| r.try_get_unchecked::<Option<String>, _>(name);
            columns.push(json!({"name":get("Field")?,"type":get("Type")?,"nullable":get("Null")?.as_deref()==Some("YES"),"defaultValue":get("Default")?,"extra":get("Extra")?,"comment":get("Comment")?}));
        }
        Ok(json!({"definition":definition,"columns":columns}))
    }
}
