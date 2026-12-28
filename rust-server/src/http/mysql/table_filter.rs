use super::{ident, Error, HashMap, Value};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Group {
    mode: Mode,
    conditions: Vec<Condition>,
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
    let group = if let Some(input) = body.get("where") {
        if q.contains_key("filterColumn") || q.contains_key("filter") {
            return Err("不能混用两种筛选格式".into());
        }
        serde_json::from_value::<Group>(input.clone()).map_err(|_| "筛选条件格式无效")?
    } else {
        match (q.get("filterColumn"), q.get("filter")) {
            (None, None) => return Ok((String::new(), vec![])),
            (Some(column), Some(value)) => Group {
                mode: Mode::All,
                conditions: vec![Condition {
                    column: column.clone(),
                    op: "contains".into(),
                    values: vec![value.clone()],
                }],
            },
            _ => return Err("筛选条件不完整".into()),
        }
    };
    if !(1..=20).contains(&group.conditions.len()) {
        return Err("请设置 1 至 20 个筛选条件".into());
    }
    let mut parts = Vec::new();
    let mut params = Vec::new();
    for Condition { column, op, values } in group.conditions {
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
        parts.push(sql);
        params.extend(values);
    }
    let join = match group.mode {
        Mode::All => " AND ",
        Mode::Any => " OR ",
    };
    Ok((format!(" WHERE {}", parts.join(join)), params))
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
    fn rejects_invalid_filters_without_reading_all_rows() {
        for condition in [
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
