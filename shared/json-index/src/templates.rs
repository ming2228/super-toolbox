//! Lower only complete, bounded return expressions emitted by jsonExamples.
//! Repeated receivers, guards and both branches must match. In particular
//! never substitute a mandatory read for a guarded read on heterogeneous rows.
use crate::expr::{Data, Step, Value};
use crate::number::Decimal;

#[derive(Debug)]
pub(crate) enum Op {
    Read,
    Equal(String),
    IsNull,
    Boolean(bool),
    Contains(String),
    Length,
    Nonempty,
    Compare(Decimal, bool),
    Stringify,
    Product,
}

#[derive(Debug)]
pub(crate) struct Template {
    pub lang: &'static str,
    pub object: bool,
    pub optional: bool,
    pub path: Vec<Step>,
    pub other: Option<Vec<Step>>,
    pub op: Op,
}

struct Field<'a> {
    expr: &'a str,
    object: bool,
    optional: bool,
    path: Vec<Step>,
    guard: String,
}

// Only portable double-quoted literals. Do not let interpolation, octal
// escapes or dialect-specific escape sequences become JSON strings.
fn quoted<'a>(lang: &str, s: &'a str) -> Option<(String, &'a str)> {
    let mut chars = s.strip_prefix('"')?.char_indices();
    let mut text = String::new();
    while let Some((i, c)) = chars.next() {
        match c {
            '"' => return Some((text, &s[i + 2..])),
            '\\' => match chars.next()?.1 {
                x @ ('"' | '\\') => text.push(x),
                '$' if lang == "php" => text.push('$'),
                '#' if lang == "ruby" => text.push('#'),
                _ => return None,
            },
            '$' if lang == "php" => return None,
            '#' if lang == "ruby" => return None,
            c if c.is_control() => return None,
            _ => text.push(c),
        }
    }
    None
}

fn read<'a>(lang: &str, s: &'a str, depth: usize) -> Option<Field<'a>> {
    if depth > 6 {
        return None;
    }
    if let Some(start) = s.strip_prefix('(') {
        if matches!(lang, "python" | "ruby") {
            let mut inner = read(lang, start, depth + 1)?;
            let x = inner.expr;
            let rest = &start[x.len()..];
            let (name, tail) = if lang == "python" {
                let (name, rest) = quoted(lang, rest.strip_prefix(".get(")?)?;
                (
                    name,
                    rest.strip_prefix(&format!(") if isinstance({x}, dict) else None)"))?,
                )
            } else {
                let (name, rest) =
                    quoted(lang, rest.strip_prefix(&format!(".is_a?(Hash) ? {x}["))?)?;
                (name, rest.strip_prefix("] : nil)")?)
            };
            inner.expr = &s[..s.len() - tail.len()];
            inner.path.push(Step::Field(name));
            inner.optional = true;
            return Some(inner);
        }
    }
    let php = lang == "php";
    let wrapped = php && s.starts_with('(');
    let input = if wrapped { &s[1..] } else { s };
    let input = if php { input.strip_prefix('$')? } else { input };
    let object = input.starts_with("value");
    let mut tail = input.strip_prefix(if object { "value" } else { "item" })?;
    let mut path = vec![];
    let mut guard = String::new();
    loop {
        let before = tail;
        let (name, rest) = if php {
            let Some(prop) = tail.strip_prefix("->") else {
                break;
            };
            if wrapped {
                let (name, rest) = quoted(lang, prop.strip_prefix('{')?)?;
                (name, rest.strip_prefix('}')?)
            } else {
                let len = prop
                    .bytes()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == b'_')
                    .count();
                if len == 0 || prop.as_bytes()[0].is_ascii_digit() {
                    return None;
                }
                (prop[..len].into(), &prop[len..])
            }
        } else if lang == "lua" || (lang == "ruby" && depth == 0) {
            let Some(sub) = tail.strip_prefix('[') else {
                break;
            };
            let (name, rest) = quoted(lang, sub)?;
            (name, rest.strip_prefix(']')?)
        } else {
            break;
        };
        if path.len() >= 6 {
            return None;
        }
        if lang == "lua" {
            // A Lua exact number is a table with these methods. Reading
            // one on a scalar is not equivalent to a missing JSON member.
            if matches!(
                name.as_str(),
                "plus" | "minus" | "times" | "div" | "eq" | "lt" | "gt" | "toFixed"
            ) {
                return None;
            }
            guard += &format!("type({}) == \"table\" and ", &s[..s.len() - before.len()]);
        }
        path.push(Step::Field(name));
        tail = rest;
    }
    if wrapped {
        tail = tail.strip_prefix(" ?? null)")?
    }
    Some(Field {
        expr: &s[..s.len() - tail.len()],
        object,
        optional: wrapped,
        path,
        guard,
    })
}

impl Field<'_> {
    fn numeric(&self, lang: &str) -> String {
        let x = self.expr;
        match lang {
            "python" => format!("type({x}) in (int, float, Decimal)"),
            "ruby" => format!("{x}.is_a?(Numeric)"),
            "php" => format!("(is_int({x}) || {x} instanceof ExactDecimal)"),
            _ => format!(
                "{}(type({x}) == \"number\" or (type({x}) == \"table\" and type({x}.eq) == \"function\"))",
                self.guard
            ),
        }
    }
}

fn operation(lang: &str, s: &str, f: &Field, other: Option<&Field>) -> Option<Op> {
    let x = f.expr;
    let num = f.numeric(lang);
    if let Some(g) = other {
        let y = g.expr;
        let n = g.numeric(lang);
        let expected = match lang {
            "python" => format!("{x} * {y} if {num} and {n} else None"),
            "ruby" => format!("{num} && {n} ? {x} * {y} : nil"),
            "php" => format!("{num} && {n} ? decimal({x})->mul({y}) : null"),
            _ => format!("{num} and {n} and decimal({x}):times({y}) or null"),
        };
        if s == expected {
            return Some(Op::Product);
        }
    }
    if lang == "lua" {
        if !f.guard.is_empty()
            && s == format!(
                "(function() if {}{x} ~= nil then return {x} end return null end)()",
                f.guard
            )
        {
            return Some(Op::Read);
        }
    } else if f.optional && x == s {
        return Some(Op::Read);
    }
    let to_string = match lang {
        "python" => format!("str({x}) if {num} else None"),
        "ruby" => format!("{num} ? {x}.to_s : nil"),
        "php" => format!("{num} ? (string){x} : null"),
        _ => String::new(),
    };
    if s == to_string {
        return Some(Op::Stringify);
    }
    let (count, nonempty) = match lang {
        "python" => (
            format!("len({x}) if isinstance({x}, list) else 0"),
            format!("isinstance({x}, list) and len({x}) > 0"),
        ),
        "ruby" => (
            format!("{x}.is_a?(Array) ? {x}.length : 0"),
            format!("{x}.is_a?(Array) && {x}.length > 0"),
        ),
        "php" => (
            format!("is_array({x}) ? count({x}) : 0"),
            format!("is_array({x}) && count({x}) > 0"),
        ),
        _ => (
            format!("{}type({x}) == \"table\" and #{x} or 0", f.guard),
            format!("{}type({x}) == \"table\" and #{x} > 0", f.guard),
        ),
    };
    if s == count {
        return Some(Op::Length);
    }
    if s == nonempty {
        return Some(Op::Nonempty);
    }
    if lang != "lua" {
        if let Some(rhs) = s.strip_prefix(&format!(
            "{x} {} ",
            if lang == "php" { "===" } else { "==" }
        )) {
            match (lang, rhs) {
                ("python", "None") | ("ruby", "nil") | ("php", "null") => return Some(Op::IsNull),
                ("python", "True") | ("ruby" | "php", "true") => return Some(Op::Boolean(true)),
                ("python", "False") | ("ruby" | "php", "false") => return Some(Op::Boolean(false)),
                _ => {}
            }
            let (v, rest) = quoted(lang, rhs)?;
            return rest.is_empty().then_some(Op::Equal(v));
        }
        let (prefix, suffix) = match lang {
            "python" => (format!("isinstance({x}, str) and "), format!(" in {x}")),
            "ruby" => (format!("{x}.is_a?(String) && {x}.include?("), ")".into()),
            "php" => (format!("is_string({x}) && str_contains({x}, "), ")".into()),
            _ => return None,
        };
        if let Some(rhs) = s.strip_prefix(&prefix) {
            let (v, rest) = quoted(lang, rhs)?;
            return (rest == suffix).then_some(Op::Contains(v));
        }
    }
    if lang == "lua" {
        let prefix = format!("{}type({x}) == \"string\" and string.find({x}, ", f.guard);
        if let Some(rhs) = s.strip_prefix(&prefix) {
            let (v, rest) = quoted(lang, rhs)?;
            return (rest == ", 1, true) ~= nil").then_some(Op::Contains(v));
        }
    }
    for gt in [false, true] {
        let op = if gt { ">" } else { "==" };
        let (prefix, suffix) = match lang {
            "python" => (format!("{num} and {x} {op} Decimal("), ")"),
            "ruby" => (format!("{num} && {x} {op} BigDecimal("), ")"),
            "php" => (
                format!("{num} && (string)decimal({x})->sub("),
                if gt { ") > 0" } else { ") === \"0\"" },
            ),
            _ => (
                format!("{num} and decimal({x}):{}(", if gt { "gt" } else { "eq" }),
                ")",
            ),
        };
        if let Some(rhs) = s.strip_prefix(&prefix).and_then(|r| r.strip_suffix(suffix)) {
            let (n, rest) = quoted(lang, rhs)?;
            if rest.is_empty() && valid_number(&n) {
                return Some(Op::Compare(Decimal::parse(&n).ok()?, gt));
            }
        }
    }
    None
}

fn valid_number(s: &str) -> bool {
    s.len() <= 80
        && s.starts_with(|c: char| c == '-' || c.is_ascii_digit())
        && serde_json::from_str::<&serde_json::value::RawValue>(s).is_ok_and(|v| v.get() == s)
        && s.split_once(['e', 'E'])
            .is_none_or(|(_, e)| e.parse::<i32>().is_ok_and(|n| (-128..=128).contains(&n)))
}

pub(crate) fn parse(lang: &str, body: &str) -> Option<Template> {
    let lang = match lang {
        "python" => "python",
        "ruby" => "ruby",
        "php" => "php",
        "lua" => "lua",
        _ => return None,
    };
    if body.len() > 4096 || body.contains(['\r', '\n', '\0', '\u{2028}', '\u{2029}']) {
        return None;
    }
    let mut fields = vec![];
    let mut rest = body;
    while let Some(i) = rest.find(['(', '$', 'i', 'v', '"']) {
        rest = &rest[i..];
        if rest.starts_with('"') {
            rest = quoted(lang, rest)?.1;
            continue;
        }
        if let Some(f) = read(lang, rest, 0).filter(|f| !f.path.is_empty()) {
            rest = &rest[f.expr.len()..];
            if !fields.iter().any(|v: &Field| v.expr == f.expr) {
                if fields.len() == 6 {
                    return None;
                }
                fields.push(f);
            }
        } else {
            rest = &rest[1..];
        }
    }
    // Lua guards visit shorter prefixes first. Only the longest receiver
    // is projected. Equal lengths retain product operand order.
    if lang == "lua" {
        fields.sort_by_key(|v| std::cmp::Reverse(v.path.len()));
    }
    let f = fields.first()?;
    let op = if let Some(op) = operation(lang, body, f, fields.get(1)) {
        op
    } else if lang == "lua" && f.path.len() == 1 {
        // The generator omits guards for direct top-level filter/sort keys.
        for field in &mut fields {
            field.guard.clear()
        }
        operation(lang, body, &fields[0], fields.get(1))?
    } else {
        return None;
    };
    let mut fields = fields.into_iter();
    let f = fields.next()?;
    let other = if matches!(op, Op::Product) {
        let g = fields.next()?;
        if g.object != f.object || g.optional != f.optional {
            return None;
        }
        Some(g.path)
    } else {
        None
    };
    Some(Template {
        lang,
        object: f.object,
        optional: f.optional || (lang == "lua" && !f.guard.is_empty()),
        path: f.path,
        other,
        op,
    })
}

fn number_text(lang: &str, raw: &str) -> Option<String> {
    if lang == "php" {
        return Some(raw.into());
    }
    if !raw.contains(['.', 'e', 'E']) {
        return Some(if raw == "-0" { "0" } else { raw }.into());
    }
    if !valid_number(raw) {
        return None;
    }
    // Python Decimal preserves the input quantum. Ruby BigDecimal#to_s
    // emits normalized scientific notation with the radix before digit 1.
    let sign = if raw.starts_with('-') { "-" } else { "" };
    let s = raw.trim_start_matches('-');
    let (mantissa, exp) = s.split_once(['e', 'E']).unwrap_or((s, "0"));
    let (whole, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let joined = format!("{whole}{frac}");
    let digits = joined.trim_start_matches('0');
    let power = exp.parse::<i32>().ok()? - frac.len() as i32;
    if lang == "ruby" {
        if digits.is_empty() {
            return Some(format!("{sign}0.0"));
        }
        return Some(format!(
            "{sign}0.{}e{}",
            digits.trim_end_matches('0'),
            power + digits.len() as i32
        ));
    }
    let digits = if digits.is_empty() { "0" } else { digits };
    let adjusted = power + digits.len() as i32 - 1;
    if power > 0 || adjusted < -6 {
        let point = if digits.len() > 1 { "." } else { "" };
        return Some(format!(
            "{sign}{}{point}{}E{adjusted:+}",
            &digits[..1],
            &digits[1..]
        ));
    }
    let left = adjusted + 1;
    if left <= 0 {
        return Some(format!("{sign}0.{}{digits}", "0".repeat((-left) as usize)));
    }
    if power == 0 {
        return Some(format!("{sign}{digits}"));
    }
    let (whole, frac) = digits.split_at(left as usize);
    Some(format!("{sign}{whole}.{frac}"))
}

pub(crate) fn token<'a>(raw: Option<&'a str>, text: &'a mut String) -> Option<Data<'a>> {
    use Data::*;
    let Some(raw) = raw else { return Some(Invalid) };
    Some(match raw.as_bytes().first()? {
        b'n' => Null,
        b't' | b'f' => Bool(raw == "true"),
        b'"' => {
            *text = serde_json::from_str(raw).ok()?;
            Str(text)
        }
        b'{' => Object(0),
        b'[' => {
            // Only the item count is observable in the recognized guards.
            let mut rest = raw[1..raw.len() - 1].trim();
            let mut count = 0;
            while !rest.is_empty() {
                let mut stream = serde_json::Deserializer::from_str(rest)
                    .into_iter::<&serde_json::value::RawValue>();
                stream.next()?.ok()?;
                count += 1;
                rest = rest[stream.byte_offset()..].trim_start();
                if !rest.is_empty() {
                    rest = rest.strip_prefix(',')?.trim_start()
                }
            }
            Array(count, false)
        }
        _ => Raw(raw),
    })
}

impl Template {
    pub fn eval<'a>(
        &self,
        first: Data<'a>,
        second: Option<Data<'a>>,
        buf: &'a mut String,
    ) -> Option<Value<'a>> {
        use Data::*;
        let read = |v| match v {
            Invalid if self.optional => Some(Null),
            Invalid => None,
            _ => Some(v),
        };
        let v = read(first)?;
        Some(match &self.op {
            Op::Read => match v {
                Raw(n) => Value::Exact(n),
                Str(s) => Value::Str(s),
                Bool(b) => Value::Bool(b),
                _ => Value::Other,
            },
            Op::IsNull => Value::Bool(matches!(v, Null)),
            Op::Boolean(b) => Value::Bool(match v {
                Bool(x) => x == *b,
                Raw(s) if self.lang == "python" => {
                    if !valid_number(s) {
                        return None;
                    }
                    Decimal::parse(s).ok()?.cmp_integer(i64::from(*b)).is_eq()
                }
                _ => false,
            }),
            Op::Equal(s) => Value::Bool(matches!(v,Str(x) if x==s)),
            Op::Contains(s) => Value::Bool(matches!(v,Str(x) if x.contains(s))),
            Op::Length | Op::Nonempty => {
                let n = match v {
                    Array(n, _) => n,
                    // Lua JSON objects only have string keys, null and
                    // exact decimals are sentinel tables. All have length 0.
                    _ => 0,
                };
                if matches!(self.op, Op::Length) {
                    Value::Num(n as f64)
                } else {
                    Value::Bool(n > 0)
                }
            }
            Op::Compare(number, gt) => {
                let yes = if let Raw(s) = v {
                    if !valid_number(s) {
                        return None;
                    }
                    let cmp = Decimal::parse(s).ok()?.cmp(number);
                    if *gt {
                        cmp.is_gt()
                    } else {
                        cmp.is_eq()
                    }
                } else {
                    false
                };
                Value::Bool(yes)
            }
            Op::Stringify => {
                if let Raw(s) = v {
                    *buf = number_text(self.lang, s)?;
                    Value::Str(buf)
                } else {
                    Value::Other
                }
            }
            Op::Product => {
                if let (Raw(a), Raw(b)) = (v, read(second?)?) {
                    *buf = crate::ir_functions::decimal_str(self.lang, "times", a, Some(b))?;
                    Value::Exact(buf)
                } else {
                    Value::Other
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use crate::{Plan, Row, TransformPlan, Value};
    fn output(lang: &str, body: &str, row: &str) -> Option<String> {
        let src = format!("return {body}{}", if lang == "php" { ";" } else { "" });
        let t = TransformPlan::compile(lang, &src, false)?;
        let mut out = vec![];
        t.apply(row.as_bytes(), 0, 1, &mut out)
            .then(|| String::from_utf8(out).unwrap())
    }
    #[test]
    fn unguarded_lua_read_must_preserve_index_errors() {
        assert!(super::parse(
            "lua",
            r#"(function() if item["k"] ~= nil then return item["k"] end return null end)()"#
        )
        .is_none());
    }
    #[test]
    fn python_get_is_not_coalescing() {
        let src = r#"item.get("n", 9)"#;
        for (row, want) in [
            (r#"{"n":null}"#, "null"),
            (r#"{"n":false}"#, "false"),
            (r#"{"n":0}"#, "0"),
            ("{}", "9"),
        ] {
            assert_eq!(output("python", src, row).as_deref(), Some(want))
        }
        assert_eq!(output("python", src, "[]"), None);
        assert_eq!(
            output("python", r#"item.get("n")"#, "{}").as_deref(),
            Some("null")
        );
    }
    #[test]
    fn guarded_fields_keep_nested_data_and_missing_values() {
        for (lang, get) in [
            (
                "python",
                r#"(item.get("a") if isinstance(item, dict) else None)"#,
            ),
            ("ruby", r#"(item.is_a?(Hash) ? item["a"] : nil)"#),
            ("php", r#"($item->{"a"} ?? null)"#),
            (
                "lua",
                r#"(function() if type(item) == "table" and item["a"] ~= nil then return item["a"] end return null end)()"#,
            ),
        ] {
            assert!(super::parse(lang, get).is_some(), "{lang}");
            for (row, want) in [
                ("{}", "null"),
                ("[]", "null"),
                (r#"{"a":false}"#, "false"),
                (r#"{"a":0}"#, "0"),
                (r#"{"a":null}"#, "null"),
                (
                    r#"{"a":[{"b":9007199254740993}]}"#,
                    r#"[{"b":9007199254740993}]"#,
                ),
            ] {
                assert_eq!(
                    output(lang, get, row).as_deref(),
                    Some(want),
                    "{lang} {row}"
                );
            }
        }
        let nested = r#"((item.get("a") if isinstance(item, dict) else None).get("b") if isinstance((item.get("a") if isinstance(item, dict) else None), dict) else None)"#;
        assert_eq!(
            output("python", nested, r#"{"a":{"b":4}}"#).as_deref(),
            Some("4")
        );
        assert_eq!(
            output("python", nested, r#"{"a":22}"#).as_deref(),
            Some("null")
        );
        assert!(super::parse(
            "python",
            r#"(item.get("x") if isinstance(value, dict) else None)"#
        )
        .is_none());
        assert!(super::parse("ruby", r##"(item.is_a?(Hash) ? item["#{x}"] : nil)"##).is_none());
        assert!(super::parse("php", r#"($item->{"$x"} ?? null)"#).is_none());
    }

    #[test]
    fn exact_numeric_templates() {
        let a = r#"(item.get("price") if isinstance(item, dict) else None)"#;
        let b = r#"(item.get("quantity") if isinstance(item, dict) else None)"#;
        let product=format!("{a} * {b} if type({a}) in (int, float, Decimal) and type({b}) in (int, float, Decimal) else None");
        assert_eq!(
            output(
                "python",
                &product,
                r#"{"price":1.00000000000000001,"quantity":2}"#
            )
            .as_deref(),
            Some("2.00000000000000002")
        );
        assert_eq!(
            output("python", &product, r#"{"price":false,"quantity":2}"#).as_deref(),
            Some("null")
        );
        assert_eq!(
            output("python", &product, r#"{"price":0}"#).as_deref(),
            Some("null")
        );
        let filter = format!("return type({a}) in (int, float, Decimal) and {a} > Decimal(\"1\")");
        let plan = Plan::new("python", &filter, "");
        assert!(matches!(plan, Plan::Ast(_)));
        for (s, want) in [
            (r#"{"price":1.000000000000000001}"#, true),
            (r#"{"price":true}"#, false),
            ("{}", false),
        ] {
            let item = crate::row::parse(s).unwrap();
            let row = Row {
                item: &item,
                index: 0,
                length: 1,
                key: None,
                projected: false,
                scalar: None,
            };
            assert_eq!(plan.eval(&row, s, &mut String::new()), Value::Bool(want))
        }
        assert_eq!(super::number_text("python", "1.2300").unwrap(), "1.2300");
        assert_eq!(
            super::number_text("python", "0.00000010").unwrap(),
            "1.0E-7"
        );
        assert_eq!(super::number_text("ruby", "123.400").unwrap(), "0.1234e3");
        assert_eq!(super::number_text("php", "1e+5").unwrap(), "1e+5");
        let php = r#"(is_int(($item->{"a"} ?? null)) || ($item->{"a"} ?? null) instanceof ExactDecimal) ? (string)($item->{"a"} ?? null) : null"#;
        assert_eq!(
            output("php", php, r#"{"a":1E05}"#).as_deref(),
            Some(r#""1E05""#)
        );
        let lua = r#"(function() if type(item) == "table" and type(item["price"]) == "table" and item["price"]["eq"] ~= nil then return item["price"]["eq"] end return null end)()"#;
        assert!(super::parse("lua", lua).is_none());
    }
}
