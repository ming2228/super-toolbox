//! Editor hints only. Never use this subset for execution or access decisions.
//! A single unrecognized token or statement delegates the entire buffer to JS.
use regex::Regex;
use serde_json::{json, Value};
use std::{collections::HashSet, sync::LazyLock};

// dt-sql-parser 4.6.1 MySqlLexer.literalNames (alphabetic keywords), plus its
// nonliteral SESSION_VARIABLES_ADMIN. Recheck when changing the editor parser.
// Even non-reserved words can trigger errors in particular grammar positions.
static KEYWORDS: LazyLock<HashSet<&str>> = LazyLock::new(|| {
    include_str!("diagnostics/keywords.txt")
        .split_ascii_whitespace()
        .collect()
});

// Require contiguous coverage. Quoted text cannot include escapes or doubled
// quotes, which depend on the active session mode. Keep identifiers ASCII.
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[ \r\n\t]+|[A-Za-z][A-Za-z0-9_]*|[0-9]+(?-u:\b)|'[^'\\\r\n\x00]*'|`[a-zA-Z_][a-zA-Z0-9_]*`|<=|>=|!=|<>|[=<>*,;.()+/-]").unwrap()
});

// Recognize complete query expressions only. This deliberately discards names
// and types: a successful editor parse must never imply that a query is safe.
struct Query<'a> {
    tokens: std::iter::Peekable<std::str::SplitAsciiWhitespace<'a>>,
}

impl Query<'_> {
    fn next_is(&mut self, expected: &str) -> bool {
        self.tokens.peek().copied() == Some(expected)
    }

    fn take(&mut self, expected: &str) -> bool {
        self.tokens.next_if_eq(&expected).is_some()
    }

    fn expect(&mut self, expected: &str) -> Option<()> {
        self.take(expected).then_some(())
    }

    fn name(&mut self) -> Option<()> {
        self.expect("id")?;
        if self.take(".") {
            self.expect("id")?;
        }
        Some(())
    }

    fn alias(&mut self, required: bool) -> Option<()> {
        if self.take("AS") || required {
            self.expect("id")
        } else {
            self.take("id");
            Some(())
        }
    }

    fn table(&mut self, depth: u8) -> Option<()> {
        if self.take("(") {
            self.subquery(depth)?;
            self.expect(")")?;
            self.alias(true)
        } else {
            self.name()?;
            self.alias(false)
        }
    }

    // The compatibility parser accepts WITH inside a CTE definition but
    // reports a diagnostic inside a derived table or EXISTS predicate.
    fn subquery(&mut self, depth: u8) -> Option<()> {
        self.next_is("SELECT").then_some(())?;
        self.query(depth.checked_sub(1)?)
    }

    fn query(&mut self, depth: u8) -> Option<()> {
        if self.take("WITH") {
            self.take("RECURSIVE");
            loop {
                self.expect("id")?;
                if self.take("(") {
                    self.expect("id")?;
                    while self.take(",") {
                        self.expect("id")?;
                    }
                    self.expect(")")?;
                }
                self.expect("AS")?;
                self.expect("(")?;
                self.query(depth.checked_sub(1)?)?;
                self.expect(")")?;
                if !self.take(",") {
                    break;
                }
            }
        }
        self.select(depth)?;
        while self.take("UNION") {
            if !self.take("ALL") {
                self.take("DISTINCT");
            }
            self.select(depth)?;
        }
        self.order(depth)?;
        if self.take("LIMIT") {
            self.expect("num")?;
            if self.take(",") || self.take("OFFSET") {
                self.expect("num")?;
            }
        }
        Some(())
    }

    fn select(&mut self, depth: u8) -> Option<()> {
        self.expect("SELECT")?;
        self.take("DISTINCT");
        if !self.take("*") {
            loop {
                // A qualified wildcard is valid only in the projection.
                if self.tokens.clone().take(3).eq(["id", ".", "*"]) {
                    self.tokens.nth(2);
                } else {
                    self.expr(depth)?;
                    self.alias(false)?;
                }
                if !self.take(",") {
                    break;
                }
            }
        }
        if self.take("FROM") {
            self.table(depth)?;
            loop {
                if self.take("LEFT") || self.take("RIGHT") {
                    self.take("OUTER");
                } else if !self.take("INNER") && !self.next_is("JOIN") {
                    break;
                }
                self.expect("JOIN")?;
                self.table(depth)?;
                self.expect("ON")?;
                loop {
                    self.name()?;
                    self.expect("cmp")?;
                    self.name()?;
                    if !self.take("AND") {
                        break;
                    }
                }
            }
        }
        if self.take("WHERE") {
            self.condition(depth)?;
        }
        if self.take("GROUP") {
            self.expect("BY")?;
            self.list(depth)?;
        }
        if self.take("HAVING") {
            self.condition(depth)?;
        }
        Some(())
    }

    fn order(&mut self, depth: u8) -> Option<()> {
        if self.take("ORDER") {
            self.expect("BY")?;
            loop {
                self.expr(depth)?;
                if !self.take("ASC") {
                    self.take("DESC");
                }
                if !self.take(",") {
                    break;
                }
            }
        }
        Some(())
    }

    fn list(&mut self, depth: u8) -> Option<()> {
        self.expr(depth)?;
        while self.take(",") {
            self.expr(depth)?;
        }
        Some(())
    }

    fn condition(&mut self, depth: u8) -> Option<()> {
        loop {
            if self.take("(") {
                self.condition(depth.checked_sub(1)?)?;
                self.expect(")")?;
            } else if self.next_is("EXISTS") || self.next_is("NOT") {
                self.take("NOT");
                self.expect("EXISTS")?;
                self.expect("(")?;
                self.subquery(depth)?;
                self.expect(")")?;
            } else {
                self.expr(depth)?;
                if self.take("IS") {
                    self.take("NOT");
                    self.expect("NULL")?;
                } else if self.take("cmp") {
                    self.expr(depth)?;
                } else {
                    self.take("NOT");
                    if self.take("IN") {
                        self.expect("(")?;
                        if self.next_is("SELECT") {
                            self.query(depth.checked_sub(1)?)?;
                        } else {
                            self.list(depth.checked_sub(1)?)?;
                        }
                        self.expect(")")?;
                    } else if self.take("BETWEEN") {
                        self.expr(depth)?;
                        self.expect("AND")?;
                        self.expr(depth)?;
                    } else {
                        self.expect("LIKE")?;
                        self.expr(depth)?;
                    }
                }
            }
            if !self.take("AND") && !self.take("OR") {
                break;
            }
        }
        Some(())
    }

    fn expr(&mut self, depth: u8) -> Option<()> {
        self.atom(depth)?;
        while self.take("+") || self.take("-") || self.take("*") || self.take("/") {
            self.atom(depth)?;
        }
        Some(())
    }

    fn atom(&mut self, depth: u8) -> Option<()> {
        if self.next_is("id") {
            return self.name();
        }
        if self.take("num") || self.take("str") || self.take("NULL") {
            return Some(());
        }
        let nested = depth.checked_sub(1)?;
        if self.take("(") {
            if self.next_is("SELECT") {
                self.query(nested)?;
            } else {
                self.expr(nested)?;
            }
            return self.expect(")");
        }
        if self.take("CASE") {
            if !self.next_is("WHEN") {
                return None;
            }
            while self.take("WHEN") {
                self.condition(nested)?;
                self.expect("THEN")?;
                self.expr(nested)?;
            }
            if self.take("ELSE") {
                self.expr(nested)?;
            }
            return self.expect("END");
        }
        let function = self.tokens.next()?;
        self.expect("(")?;
        let mut window = false;
        let mut aggregate = false;
        match function {
            "COUNT" if self.take("*") => aggregate = true,
            "COUNT" | "SUM" | "AVG" | "MIN" | "MAX" => {
                aggregate = !self.take("DISTINCT");
                self.expr(nested)?;
            }
            "ROW_NUMBER" | "RANK" | "DENSE_RANK" => window = true,
            "NOW" | "CURRENT_TIMESTAMP" => (),
            "IFNULL" | "DATE_FORMAT" => {
                self.expr(nested)?;
                self.expect(",")?;
                self.expr(nested)?;
            }
            "COALESCE" | "CONCAT" => self.list(nested)?,
            "ROUND" => {
                self.expr(nested)?;
                if self.take(",") {
                    self.expr(nested)?;
                }
            }
            "YEAR" | "MONTH" | "DAY" | "UPPER" | "LOWER" | "LENGTH" | "ABS" => self.expr(nested)?,
            _ => return None,
        }
        self.expect(")")?;
        if window || (aggregate && self.next_is("OVER")) {
            self.expect("OVER")?;
            self.expect("(")?;
            if self.take("PARTITION") {
                self.expect("BY")?;
                self.list(nested)?;
            }
            self.order(nested)?;
            self.expect(")")?;
        }
        Some(())
    }
}

fn check(statement: &str, end: usize, errors: &mut Vec<Value>) -> Option<()> {
    if statement == "SELECT " {
        if errors.len() < 20 {
            errors.push(json!({"from":end-1,"to":end,"message":"Statement is incomplete"}));
        }
    } else if !statement.is_empty() {
        let mut query = Query {
            tokens: statement.split_ascii_whitespace().peekable(),
        };
        query.query(16)?;
        if query.tokens.next().is_some() {
            return None;
        }
    }
    Some(())
}

pub(super) fn diagnostics(body: &Value) -> Option<Value> {
    let sql = body.get("sql")?.as_str()?;
    if sql.len() > 300_000 && sql.encode_utf16().count() > 300_000 {
        return None;
    }
    let mut errors = Vec::new();
    let mut statement = String::new();
    let mut cursor = 0;
    let mut end = 0;
    let mut extra_bytes = 0;
    for token in TOKEN.find_iter(sql) {
        if token.start() != cursor {
            return None;
        }
        cursor = token.end();
        let text = token.as_str();
        let first = text.as_bytes()[0];
        if first.is_ascii_whitespace() {
            continue;
        }
        if first == b';' {
            check(&statement, end, &mut errors)?;
            statement.clear();
            continue;
        }
        let upper;
        let normalized = match first {
            b'0'..=b'9' => "num",
            b'\'' => {
                extra_bytes += text.len() - text.encode_utf16().count();
                "str"
            }
            b'`' => "id",
            b'=' | b'!' | b'<' | b'>' => "cmp",
            b'-' if sql[cursor..].starts_with('-') => return None,
            b',' | b'*' | b'.' | b'(' | b')' | b'+' | b'-' | b'/' => text,
            _ => {
                upper = text.to_ascii_uppercase();
                match upper.as_str() {
                    "SELECT" | "FROM" | "WHERE" | "AND" | "OR" | "LIKE" | "IS" | "NOT" | "NULL"
                    | "JOIN" | "ON" | "AS" | "INNER" | "LEFT" | "RIGHT" | "OUTER" | "GROUP"
                    | "WITH" | "RECURSIVE" | "UNION" | "ALL" | "DISTINCT" | "HAVING" | "EXISTS"
                    | "IN" | "BETWEEN" | "CASE" | "WHEN" | "THEN" | "ELSE" | "END" | "OVER"
                    | "PARTITION" | "COUNT" | "AVG" | "SUM" | "MIN" | "MAX" | "ROW_NUMBER"
                    | "RANK" | "DENSE_RANK" | "NOW" | "CURRENT_TIMESTAMP" | "IFNULL"
                    | "COALESCE" | "CONCAT" | "ROUND" | "DATE_FORMAT" | "YEAR" | "MONTH"
                    | "DAY" | "UPPER" | "LOWER" | "LENGTH" | "ABS" | "BY" | "ORDER" | "ASC"
                    | "DESC" | "LIMIT" | "OFFSET" => upper.as_str(),
                    "TYPE" | "NAME" | "USER" | "STATUS" | "VALUE" | "DATA" | "CODE" => "id",
                    word if KEYWORDS.contains(word) => return None,
                    _ => "id",
                }
            }
        };
        statement.push_str(normalized);
        statement.push(' ');
        end = cursor - extra_bytes;
    }
    if cursor != sql.len() {
        return None;
    }
    check(&statement, end, &mut errors)?;
    Some(Value::Array(errors))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_examples() {
        for sql in [
            "SELECT a.id FROM a JOIN b ON a.id=b.id",
            "SELECT a.id,b.qty FROM products AS a LEFT JOIN stock b ON a.id=b.product_id WHERE b.qty>0 ORDER BY a.id",
            "", " ; ; ", "SELECT 1", "select * from t_1_2 where id = '2' and name like 'item%' order by id limit 500",
            "SELECT name FROM sku_attr_shop WHERE type = 4 AND name != '中文' GROUP BY name;",
            "select id, `order` from users where deleted_at is null order by id desc limit 10 offset 5;",
        ] {
            assert_eq!(diagnostics(&json!({"sql":sql})), Some(json!([])), "{sql}");
        }
    }

    #[test]
    fn query_expressions() {
        for sql in [
            "SELECT COUNT(*) FROM orders WHERE amount > 0",
            "SELECT category, COUNT(DISTINCT product_id) AS n, ROUND(AVG(price),2), SUM(qty*price) total FROM orders GROUP BY category HAVING COUNT(*)>1 ORDER BY total DESC LIMIT 10",
            "SELECT CASE WHEN amount BETWEEN 1 AND 10 THEN 'low' ELSE 'high' END AS band FROM orders",
            "SELECT u.* FROM users u WHERE u.id NOT IN (SELECT user_id FROM orders) AND EXISTS (SELECT 1 FROM tags t WHERE t.id=u.id)",
            "SELECT x FROM (SELECT 1 AS x UNION ALL SELECT 2) q WHERE x IN (1,2,3)",
            "WITH counts AS (SELECT user_id, COUNT(*) n FROM orders GROUP BY user_id) SELECT * FROM counts WHERE n>1",
            "WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<10) SELECT * FROM nums",
            "SELECT ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC) AS rn, SUM(amount) OVER (PARTITION BY user_id) FROM orders",
            "SELECT DATE_FORMAT(created_at,'%Y'), COALESCE(SUM(amount),0), MIN(amount), MAX(amount) FROM orders GROUP BY YEAR(created_at)",
            "SELECT (SELECT MAX(price) FROM orders) AS highest; SELECT COUNT(*) FROM orders WHERE (amount>0 OR qty>0) AND user_id IS NOT NULL",
        ] {
            assert_eq!(diagnostics(&json!({"sql":sql})), Some(json!([])), "{sql}");
        }
    }

    #[test]
    fn malformed_complex_queries_and_effects_require_the_full_parser() {
        for sql in [
            "SELECT 1 FROM (WITH xy AS (SELECT 1) SELECT * FROM xy) tmp",
            "SELECT 1 FROM x WHERE EXISTS (WITH xy AS (SELECT 1) SELECT * FROM xy)",
            "SELECT COUNT( FROM orders",
            "SELECT COUNT(*) FROM orders WHERE amount >",
            "SELECT * FROM orders WHERE id IN ()",
            "WITH x AS (SELECT id FROM t) DELETE FROM t",
            "SELECT COUNT(*) FROM orders; SELECT bad FROM",
            "SELECT ROW_NUMBER() OVER (ORDER BY) FROM orders",
            "SELECT 1 UNION ALL",
            "SELECT 1 FROM t WHERE id BETWEEN 1",
            "SELECT CASE WHEN amount > 0 THEN 1 FROM orders",
            "SELECT 1 INTO OUTFILE 'fixture.txt'",
            "SELECT 1-- 2",
            "SELECT /*!50000 2 */ 1",
            "SELECT COUNT(*) FROM orders WHERE amount=1OR id=2",
        ] {
            assert_eq!(diagnostics(&json!({"sql":sql})), None, "{sql}");
        }
        let deep = format!("SELECT {}1{}", "ABS(".repeat(1000), ")".repeat(1000));
        assert_eq!(diagnostics(&json!({"sql":deep})), None);
    }

    #[test]
    fn incomplete_statements_keep_utf16_positions_and_diagnostic_limit() {
        let sql = "SELECT '😀;';\nSELECT ";
        assert_eq!(
            diagnostics(&json!({"sql":sql})),
            Some(json!([{"from":19,"to":20,"message":"Statement is incomplete"}]))
        );
        assert_eq!(
            diagnostics(&json!({"sql":"select;".repeat(25)}))
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            20
        );
    }

    #[test]
    fn delegate_unsupported_inputs_without_partial_results() {
        for sql in [
            "SELECT * FROM x LEFT JOIN y ON x.id=",
            "SELECT a.id FROM a JOIN b USING (id)",
            "SELECT * FROM a JOIN b ON 1=1",
            "SELECT * FROM a FULL OUTER JOIN b ON a.id=b.id",
            "select from",
            "select active from t",
            "SELECT; SELECT 1 +",
            "select * from t where id =",
            "select 'oops",
            "SELECT 'a\\b'",
            "select 1 /*",
            "SELECT 1 /*! */",
            "select 2x",
            "SELECT * FROM t LIMIT 1OFFSET 2",
            "SELECT * FROM t WHERE id=1OR id=2",
            "select 1.5",
            "select * from t join u",
            "update t set id=1",
            "DELIMITER //\nSELECT 1//",
        ] {
            assert_eq!(diagnostics(&json!({"sql":sql})), None, "{sql}");
        }
        assert_eq!(diagnostics(&json!({"sql":1})), None);
        let sql = format!("SELECT '{} '", "😀".repeat(149995));
        assert_eq!(diagnostics(&json!({"sql":sql})), Some(json!([])));
        assert_eq!(diagnostics(&json!({"sql":sql+" "})), None);
    }
}
