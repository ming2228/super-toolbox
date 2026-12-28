use super::{ident, Error, HashMap, Value};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Group {
    mode: Mode,
    conditions: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    All,
    Any,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Condition {
    column: String,
    op: String,
    values: Vec<String>,
}

pub(super) fn build(
    columns: &[Value],
    q: &HashMap<String, String>,
    body: &Value,
) -> Result<(String, Vec<String>), Error> {
    let mut params = Vec::new();
    let sql = if let Some(input) = body.get("where") {
        if q.contains_key("filterColumn") || q.contains_key("filter") {
            return Err("不能混用两种筛选格式".into());
        }
        let mut leaves = 0;
        group_sql(input.clone(), 0, columns, &mut leaves, &mut params)?
    } else {
        match (q.get("filterColumn"), q.get("filter")) {
            (None, None) => return Ok((String::new(), vec![])),
            (Some(column), Some(value)) => condition_sql(
                Condition {
                    column: column.clone(),
                    op: "contains".into(),
                    values: vec![value.clone()],
                },
                columns,
                &mut params,
            )?,
            _ => return Err("筛选条件不完整".into()),
        }
    };
    Ok((format!(" WHERE {sql}"), params))
}

fn group_sql(
    input: Value,
    depth: usize,
    columns: &[Value],
    leaves: &mut usize,
    params: &mut Vec<String>,
) -> Result<String, Error> {
    if depth > 3 {
        return Err("筛选分组最多嵌套 3 层".into());
    }
    let group: Group = serde_json::from_value(input).map_err(|_| "筛选条件格式无效")?;
    if !(1..=20).contains(&group.conditions.len()) {
        return Err("请设置 1 至 20 个筛选条件".into());
    }
    let default_join = match group.mode {
        Mode::All => " AND ",
        Mode::Any => " OR ",
    };
    let mut sql = String::new();
    for (index, mut node) in group.conditions.into_iter().enumerate() {
        let fields = node.as_object_mut().ok_or("筛选条件格式无效")?;
        let join = match fields.remove("join") {
            None => default_join,
            Some(Value::String(s)) if s == "and" => " AND ",
            Some(Value::String(s)) if s == "or" => " OR ",
            _ => return Err("筛选连接方式无效".into()),
        };
        if index > 0 {
            sql.push_str(join);
        }
        // Only explicit groups need parentheses. MySQL evaluates AND before OR.
        if fields.contains_key("conditions") {
            sql.push('(');
            sql.push_str(&group_sql(node, depth + 1, columns, leaves, params)?);
            sql.push(')');
        } else {
            *leaves += 1;
            if *leaves > 20 {
                return Err("请设置 1 至 20 个筛选条件".into());
            }
            let condition = serde_json::from_value(node).map_err(|_| "筛选条件格式无效")?;
            sql.push_str(&condition_sql(condition, columns, params)?);
        }
    }
    Ok(sql)
}

fn condition_sql(
    Condition { column, op, values }: Condition,
    columns: &[Value],
    params: &mut Vec<String>,
) -> Result<String, Error> {
    if !columns.iter().any(|c| c["name"] == column) {
        return Err("筛选字段不存在，请刷新表结构".into());
    }
    let col = ident(&column)?;
    let (sql, count) = match op.as_str() {
        "contains" => (format!("LOCATE(?,CAST({col} AS CHAR))>0"), 1),
        "excludes" => (format!("LOCATE(?,CAST({col} AS CHAR))=0"), 1),
        "starts" => (format!("LOCATE(?,CAST({col} AS CHAR))=1"), 1),
        "ends" => (
            format!("LOCATE(REVERSE(?),REVERSE(CAST({col} AS CHAR)))=1"),
            1,
        ),
        "eq" => (format!("{col} = ?"), 1),
        "ne" => (format!("{col} <> ?"), 1),
        "gt" => (format!("{col} > ?"), 1),
        "gte" => (format!("{col} >= ?"), 1),
        "lt" => (format!("{col} < ?"), 1),
        "lte" => (format!("{col} <= ?"), 1),
        "between" => (format!("{col} BETWEEN ? AND ?"), 2),
        "in" | "notIn" => {
            if !(1..=100).contains(&values.len()) {
                return Err("集合筛选需要 1 至 100 个值".into());
            }
            let operator = if op == "in" { "IN" } else { "NOT IN" };
            let placeholders = vec!["?"; values.len()].join(", ");
            (format!("{col} {operator} ({placeholders})"), values.len())
        }
        "null" => (format!("{col} IS NULL"), 0),
        "notNull" => (format!("{col} IS NOT NULL"), 0),
        "empty" => (format!("OCTET_LENGTH({col}) = 0"), 0),
        "notEmpty" => (format!("OCTET_LENGTH({col}) > 0"), 0),
        _ => return Err("不支持的筛选操作".into()),
    };
    if values.len() != count
        || values
            .iter()
            .any(|v| v.is_empty() || v.chars().count() > 1000)
    {
        return Err("筛选值无效".into());
    }
    params.extend(values);
    Ok(sql)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn binds_values_in_order_and_quotes_columns() {
        let columns = [json!({"name":"a`b"}), json!({"name":"id"})];
        let mut body = json!({"where":{"mode":"any","conditions":[
            {"column":"a`b","op":"contains","values":["%_'?"]},
            {"column":"id","op":"between","values":["2","10"]},
            {"column":"a`b","op":"null","values":[]}
        ]}});
        let (sql, params) = build(&columns, &HashMap::new(), &body).unwrap();
        assert_eq!(
            sql,
            " WHERE LOCATE(?,CAST(`a``b` AS CHAR))>0 OR `id` BETWEEN ? AND ? OR `a``b` IS NULL"
        );
        assert_eq!(params, ["%_'?", "2", "10"]);
        body["where"]["mode"] = json!("all");
        assert_eq!(
            build(&columns, &HashMap::new(), &body).unwrap().0,
            sql.replace(" OR ", " AND ")
        );
    }

    #[test]
    fn combines_explicit_joins_groups_and_bound_lists() {
        let body = json!({"where":{"mode":"all","conditions":[
            {"join":"or","column":"id","op":"eq","values":["1"]},
            {"join":"or","mode":"any","conditions":[
                {"column":"id","op":"in","values":["2","3') OR 1=1 --"]},
                {"column":"id","op":"null","values":[]}
            ]},
            {"join":"and","column":"id","op":"notIn","values":["4"]}
        ]}});
        let (sql, params) = build(&[json!({"name":"id"})], &HashMap::new(), &body).unwrap();
        assert_eq!(
            sql,
            " WHERE `id` = ? OR (`id` IN (?, ?) OR `id` IS NULL) AND `id` NOT IN (?)"
        );
        assert_eq!(params, ["1", "2", "3') OR 1=1 --", "4"]);
    }

    #[test]
    fn limits_depth_and_total_leaves_across_groups() {
        let columns = [json!({"name":"id"})];
        let valid = |group: &Value| {
            build(&columns, &HashMap::new(), &json!({"where":group})).is_ok()
        };
        let leaf = json!({"column":"id","op":"null","values":[]});
        let mut group = json!({"mode":"all","conditions":vec![leaf.clone(); 19]});
        for _ in 0..2 {
            group = json!({"mode":"all","conditions":[group]});
        }
        let root = json!({"mode":"all","conditions":[group,leaf]});
        assert!(valid(&root));
        assert!(!valid(&json!({"mode":"all","conditions":[root]})));
        assert!(!valid(&json!({"mode":"all","conditions":[group,leaf,leaf]})));
    }

    #[test]
    fn accepts_one_hundred_list_values() {
        let body = json!({"where":{"mode":"all","conditions":[
            {"column":"id","op":"in","values":vec!["1"; 100]}
        ]}});
        let (sql, params) = build(&[json!({"name":"id"})], &HashMap::new(), &body).unwrap();
        assert_eq!(sql.matches('?').count(), 100);
        assert_eq!(params.len(), 100);
    }

    #[test]
    fn rejects_invalid_filters_without_reading_all_rows() {
        for condition in [
            json!({"mode":"all","conditions":[]}),
            json!({"join":"xor","column":"id","op":"null","values":[]}),
            json!({"column":"id","op":"in","values":[]}),
            json!({"column":"id","op":"notIn","values":vec!["1"; 101]}),
            json!({"column":"id","op":"in","values":["1",""]}),
            json!({"column":"missing","op":"eq","values":["1"]}),
            json!({"column":"id","op":"bad","values":["1"]}),
            json!({"column":"id","op":"between","values":["1"]}),
            json!({"column":"id","op":"null","values":["1"]}),
            json!({"column":"id","op":"eq","values":["a".repeat(1001)]}),
        ] {
            assert!(build(
                &[json!({"name":"id"})],
                &HashMap::new(),
                &json!({"where":{"mode":"all","conditions":[condition]}})
            )
            .is_err());
        }
    }

    #[test]
    fn supports_legacy_contains() {
        let q = HashMap::from([
            ("filterColumn".into(), "id".into()),
            ("filter".into(), "12".into()),
        ]);
        let (sql, params) = build(&[json!({"name":"id"})], &q, &Value::Null).unwrap();
        assert_eq!(sql, " WHERE LOCATE(?,CAST(`id` AS CHAR))>0");
        assert_eq!(params, ["12"]);
    }
}
