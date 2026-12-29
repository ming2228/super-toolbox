// Narrow, independent MCP analysis. Only complete SELECTs with one physical
// relation, no expressions or comments. Return dependencies, never a grant.
// Views, temporary tables and account permissions are checked by mysqlMcpPolicy.
use regex::Regex;
use std::sync::LazyLock;

pub(super) fn relation(sql: String) -> Option<String> {
    static SIMPLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i-u)\A[ \r\n\t]*SELECT[ \r\n\t]+(?:\*|COUNT\(\*\))[ \r\n\t]+FROM[ \r\n\t]+",
            r"(?:(?:\x60([A-Za-z_][A-Za-z0-9_]{0,63})\x60|([A-Za-z][A-Za-z0-9_]{0,63}))\.)?",
            r"(?:\x60([A-Za-z_][A-Za-z0-9_]{0,63})\x60|([A-Za-z][A-Za-z0-9_]{0,63}))",
            r"(?:[ \r\n\t]+LIMIT[ \r\n\t]+[0-9]{1,9})?[ \r\n\t]*;?[ \r\n\t]*\z"
        ))
        .unwrap()
    });
    if sql.len() > 512 {
        return None;
    }
    let captures = SIMPLE.captures(&sql)?;
    for i in [2, 4] {
        if let Some(name) = captures.get(i) {
            if include_str!("native/diagnostics/keywords.txt")
                .split_ascii_whitespace()
                .any(|word| name.as_str().eq_ignore_ascii_case(word))
            {
                return None;
            }
        }
    }
    let schema = captures.get(1).or(captures.get(2)).map(|s| s.as_str());
    let table = captures.get(3).or(captures.get(4))?.as_str();
    Some(schema.map_or_else(|| table.to_owned(), |s| format!("{s}.{table}")))
}

#[cfg(test)]
mod tests {
    use super::relation;
    #[test]
    fn mcp_dependencies_never_accept_other_clauses() {
        for (sql, name) in [
            ("SELECT * FROM users", "users"),
            (
                "select COUNT(*) from `myDB`.`My_Table` LIMIT 10;",
                "myDB.My_Table",
            ),
        ] {
            assert_eq!(relation(sql.into()).as_deref(), Some(name));
        }
        for sql in [
            "select * from users; select 1",
            "select * from users into outfile 'x'",
            "select * from users /*! limit 1 */",
            "SELECT * FROM select",
            "select * from a,b",
            "select f() from x",
            "select * from a join b",
            "select * from `a.b`",
            "delete from t",
        ] {
            assert_eq!(relation(sql.into()), None);
        }
    }
}
