//! Evidence of a language exception after an operation declines a value.
//! False means "unknown": replay the original script, including its catch.
//! Limits, unsupported coercions and non-finite *results* are not exceptions.
use super::{array, field_edits, D};

fn nullish(v: &D) -> bool {
    matches!(v, D::Missing) || v.json() == Some("null")
}
fn raw(v: &D) -> &str {
    v.json().unwrap_or("")
}
fn zero(v: &D) -> bool {
    let s = raw(v);
    let m = s.split(['e', 'E']).next().unwrap_or("");
    m.contains('0') && m.bytes().all(|b| matches!(b, b'0' | b'-' | b'.'))
}
fn number(v: &D) -> bool {
    raw(v).starts_with(|c: char| c == '-' || c.is_ascii_digit())
}
fn integer(v: &D) -> bool {
    number(v) && !raw(v).contains(['.', 'e', 'E']) && !matches!(v, D::Decimal(_))
}
fn bool_value(v: &D) -> bool {
    matches!(raw(v), "true" | "false")
}
fn radix(s: &str) -> u32 {
    match s.as_bytes() {
        [b'0', b'x' | b'X', ..] => 16,
        [b'0', b'o' | b'O', ..] => 8,
        [b'0', b'b' | b'B', ..] => 2,
        _ => 10,
    }
}
fn invalid_bigint(v: &D) -> bool {
    if let Some(s) = v.string() {
        let s = s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if s.is_empty() {
            return false;
        }
        let base = radix(s);
        let digits = if base == 10 {
            s.strip_prefix(['+', '-']).unwrap_or(s)
        } else {
            &s[2..]
        };
        return digits.is_empty() || !digits.chars().all(|c| c.is_digit(base));
    }
    nullish(v) || raw(v).starts_with('{') || v.num().is_some_and(|x| x.fract() != 0.)
}

// decimal.js also accepts signed radix prefixes, fractional mantissas,
// binary exponents and digit separators. Leave uncertain forms to the VM.
fn bad_decimal_text(lang: &str, text: &str) -> bool {
    if lang == "php" {
        return !text.starts_with(|c: char| c == '-' || c.is_ascii_digit())
            || serde_json::from_str::<&serde_json::value::RawValue>(text)
                .map_or(true, |token| token.get() != text);
    }
    if !text.is_ascii() {
        return matches!(lang, "javascript" | "typescript" | "lua");
    }
    let s = text.trim();
    let s = s.strip_prefix(['+', '-']).unwrap_or(s);
    if matches!(lang, "python" | "ruby") {
        let lower = s.to_ascii_lowercase();
        if matches!(lower.as_str(), "inf" | "infinity")
            || lower.starts_with("nan")
            || lower.starts_with("snan")
        {
            return false;
        }
    }
    if s.contains('_') {
        return false;
    }
    let base = radix(s);
    let (s, markers) = if base == 10 {
        (s, ['e', 'E'])
    } else {
        (&s[2..], ['p', 'P'])
    };
    if lang == "ruby"
        && s.contains(['d', 'D'])
        && s.starts_with(|c: char| c.is_ascii_digit() || c == '.')
    {
        return false;
    }
    let mantissa = if let Some((m, exp)) = s.split_once(markers) {
        let exp = exp.strip_prefix(['+', '-']).unwrap_or(exp);
        if exp.is_empty() || !exp.bytes().all(|b| b.is_ascii_digit()) {
            return true;
        }
        m
    } else {
        s
    };
    let mut point = false;
    let mut digit = false;
    for c in mantissa.chars() {
        if c == '.' && !point {
            point = true;
        } else if c.is_digit(base) {
            digit = true;
        } else {
            return true;
        }
    }
    !digit
}
fn bad_decimal(lang: &str, v: &D) -> bool {
    if let Some(s) = v.string() {
        return bad_decimal_text(lang, &s);
    }
    nullish(v)
        || (bool_value(v) && lang != "python")
        || raw(v).starts_with('{')
        || (raw(v).starts_with('[') && lang != "python")
}

// Only the conversion to ISO throws on an invalid date. The constructor,
// getTime(), dayjs.format(), etc. can return observable non-throwing values.
pub(super) fn invalid_date(lang: &str, constructor: &str, v: &D) -> bool {
    if !matches!(lang, "javascript" | "typescript") {
        return false;
    }
    match constructor {
        "new Date" => {
            if matches!(v, D::Missing) {
                return true;
            }
        }
        "dayjs" => {
            if raw(v) == "null" {
                return true;
            }
        }
        "dayjs.unix" => {
            return matches!(v, D::Missing)
                || v.num().is_some_and(|x| x.abs() > 8_640_000_000_000.);
        }
        _ => return false,
    }
    v.num().is_some_and(|x| x.abs() > 8_640_000_000_000_000.)
        || v.string()
            .is_some_and(|s| s.is_ascii() && !s.bytes().any(|b| b.is_ascii_digit()))
}

pub(super) fn call(lang: &str, name: &str, receiver: Option<&D>, args: &[D]) -> bool {
    if matches!(lang, "javascript" | "typescript") {
        if let Some(r) = receiver {
            if nullish(r) {
                return true;
            }
            match name {
                "map" | "filter" | "reduce" | "reduceRight" | "every" | "some" | "sort"
                | "join" | "flat" | "flatMap" | "find" | "findIndex" | "forEach" | "push"
                | "pop" | "shift" | "unshift" | "splice" | "reverse" => {
                    return !raw(r).starts_with('[')
                }
                "trim" | "trimStart" | "trimEnd" | "toLowerCase" | "toUpperCase" | "split"
                | "replace" | "replaceAll" | "charAt" | "charCodeAt" | "substring"
                | "startsWith" | "endsWith" | "padStart" | "padEnd" | "match" | "repeat" => {
                    return !raw(r).starts_with('"')
                }
                "slice" | "includes" | "indexOf" | "lastIndexOf" | "concat" | "at" => {
                    return !raw(r).starts_with(['[', '"']) && !number(r)
                }
                "plus" | "minus" | "times" | "div" | "dividedBy" | "sub" | "mul" | "eq" | "cmp"
                | "gt" | "gte" | "lt" | "lte"
                    if matches!(r, D::Decimal(_)) =>
                {
                    return args.first().is_some_and(|x| bad_decimal(lang, x))
                }
                "toFixed" if number(r) => {
                    return args
                        .first()
                        .and_then(D::num)
                        .is_some_and(|n| n.trunc() < 0. || n.trunc() > 1_000_000_000.)
                }
                "toISOString" | "getTime" if !matches!(r, D::Date(..)) => return true,
                _ => return false,
            }
        }
        return match (name, args) {
            ("BigInt", [v]) => invalid_bigint(v),
            (
                "BigInt" | "decimal" | "Decimal" | "new Decimal" | "Object.keys" | "Object.values"
                | "Object.entries",
                [],
            ) => true,
            ("decimal" | "Decimal" | "new Decimal", [v]) => bad_decimal(lang, v),
            ("Decimal.sum" | "Decimal.min" | "Decimal.max", values) => {
                values.iter().any(|v| bad_decimal(lang, v))
            }
            ("Object.keys" | "Object.values" | "Object.entries", [v]) => nullish(v),
            ("new Date" | "dayjs" | "dayjs.unix", [v]) => matches!(v, D::Big(_)),
            // The installed stringifyExact supports BigInt and Decimal. Only
            // its numeric indentation argument is coerced through Math.min.
            ("JSON.stringify", [_, _, D::Big(_)]) => true,
            (name, values)
                if name.starts_with("Math.")
                    && matches!(
                        name,
                        "Math.floor"
                            | "Math.ceil"
                            | "Math.abs"
                            | "Math.trunc"
                            | "Math.round"
                            | "Math.max"
                            | "Math.min"
                            | "Math.sqrt"
                    ) =>
            {
                values
                    .iter()
                    .take(if matches!(name, "Math.min" | "Math.max") {
                        values.len()
                    } else {
                        1
                    })
                    .any(|v| matches!(v, D::Big(_)))
            }
            _ => false,
        };
    }
    match (lang, name, receiver, args) {
        ("python", "Decimal", None, [v])
        | ("ruby", "BigDecimal", None, [v])
        | ("lua" | "php", "decimal", None, [v]) => bad_decimal(lang, v),
        ("python", _, Some(v), _) if nullish(v) => !name.starts_with('_'),
        ("python", "int", None, [v]) => {
            nullish(v)
                || raw(v).starts_with(['[', '{'])
                || v.string().is_some_and(|s| {
                    let s = s.trim();
                    let digits = s.strip_prefix(['+', '-']).unwrap_or(s);
                    digits.is_ascii()
                        && !digits.contains('_')
                        && (digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()))
                })
        }
        (
            "python",
            "len" | "sum" | "sorted" | "any" | "all" | "max" | "min" | "list",
            None,
            [v],
        ) => {
            number(v)
                || nullish(v)
                || bool_value(v)
                || (matches!(name, "max" | "min") && matches!(raw(v), "[]" | "{}" | "\"\""))
        }
        (
            "ruby",
            "join" | "sum" | "sort" | "uniq" | "map" | "flatten" | "first" | "last" | "length"
            | "size",
            Some(v),
            _,
        ) => nullish(v),
        (
            "php",
            "array_sum" | "array_slice" | "array_unique" | "array_values" | "array_keys" | "count"
            | "array_reverse",
            None,
            [v, ..],
        ) => !raw(v).starts_with('['),
        ("lua", "div", Some(D::Decimal(_)), [v]) => zero(v),
        ("lua", "table.concat" | "pairs", None, [v, ..]) => {
            bool_value(v) || raw(v).starts_with('"')
        }
        ("lua", "__len", None, [v]) => bool_value(v) || v.num().is_some(),
        _ => false,
    }
}

pub(super) fn binary(lang: &str, op: &str, a: &D, b: &D) -> bool {
    let arithmetic =
        matches!(op, "+" | "-" | "*" | "/" | "%" | "**") || (lang == "python" && op == "//");
    let compare = matches!(op, "<" | ">" | "<=" | ">=");
    match lang {
        "javascript" | "typescript" if arithmetic => {
            let big = |v: &D| matches!(v, D::Big(_));
            if big(a) && big(b) {
                return matches!(op, "/" | "%") && zero(b)
                    || op == "**" && raw(b).starts_with('-') && !zero(b);
            }
            let other = if big(a) {
                b
            } else if big(b) {
                a
            } else {
                return false;
            };
            nullish(other)
                || bool_value(other)
                || other.num().is_some()
                || op != "+" && raw(other).starts_with('"')
        }
        "python" if arithmetic || compare => {
            // String formatting accepts None as a normal substitution.
            if op == "%" && raw(a).starts_with('"') {
                return false;
            }
            if nullish(a) || nullish(b) {
                return true;
            }
            if matches!(op, "/" | "%" | "//")
                && (number(a) || bool_value(a))
                && (zero(b) || raw(b) == "false")
            {
                return true;
            }
            let mixed = (number(a) || bool_value(a)) != (number(b) || bool_value(b));
            mixed && op != "*" && op != "%" && !matches!(a, D::Missing) && !matches!(b, D::Missing)
        }
        "ruby" if arithmetic => {
            nullish(a) || matches!(op, "/" | "%") && integer(a) && integer(b) && zero(b)
        }
        "php" => matches!(op, "/" | "%") && integer(a) && integer(b) && zero(b),
        "lua" if arithmetic => {
            bool_value(a)
                || bool_value(b)
                || (op == "/" && matches!(a, D::Decimal(_)) && zero(b))
                || (op == "%"
                    && integer(a)
                    && integer(b)
                    && zero(b)
                    && a.num().is_some()
                    && b.num().is_some())
        }
        _ => false,
    }
}

pub(super) fn get(lang: &str, base: &D, key: &D) -> bool {
    match lang {
        "javascript" | "typescript" => nullish(base),
        "python" => {
            let value = raw(base);
            if nullish(base) || number(base) || bool_value(base) {
                return true;
            }
            if value.starts_with('{') {
                let Some(name) = key.string() else {
                    return false;
                };
                let mut found = false;
                return field_edits::fields(value, |k, _, _| {
                    found |= k == name;
                    Some(())
                })
                .is_some()
                    && !found;
            }
            if value.starts_with(['[', '"']) {
                let Ok(i) = raw(key).parse::<i64>() else {
                    return !bool_value(key) && !number(key);
                };
                let len = if value.starts_with('[') {
                    array(value).map(|items| items.len())
                } else {
                    base.string().map(|s| s.chars().count())
                };
                return len.is_some_and(|n| i >= n as i64 || i < -(n as i64));
            }
            false
        }
        "ruby" => {
            nullish(base)
                || bool_value(base)
                || raw(base).starts_with('[') && raw(key).starts_with('"')
        }
        "lua" => matches!(base, D::Missing) || bool_value(base) || base.num().is_some(),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bigint_distinguishes_unsupported_but_legal_coercions() {
        for s in ["1.", "3.12", "not an id", "-0x5", "3e3", "+", "0b2"] {
            assert!(invalid_bigint(&D::text(s)), "{s}");
        }
        for s in [
            "",
            " 34 ",
            "0xf",
            "0b01",
            "0o10",
            "+03",
            "123456789012345678901234567890123456789012",
        ] {
            assert!(!invalid_bigint(&D::text(s)), "{s}");
        }
        assert!(invalid_bigint(&D::raw("3.12")));
        assert!(invalid_bigint(&D::Missing));
        for value in ["true", "false", "[]", "[1]", "1.00"] {
            assert!(!invalid_bigint(&D::raw(value)), "{value}");
        }
    }

    #[test]
    fn decimal_syntax_and_division_follow_each_runtime() {
        for lang in ["javascript", "typescript", "ruby", "lua", "python", "php"] {
            assert!(bad_decimal(lang, &D::text("bad")), "{lang}");
            assert!(!bad_decimal(lang, &D::text("1.0e+2")), "{lang}");
            assert_eq!(
                binary(lang, "/", &D::int(3), &D::int(0)),
                matches!(lang, "ruby" | "php" | "python"),
                "{lang}"
            );
        }
        for s in ["3.", ".3", "1_2", "0xF.5p3", "0b1101", "1e+3"] {
            assert!(!bad_decimal("javascript", &D::text(s)), "{s}");
            assert!(bad_decimal("php", &D::text(s)) || s == "1e+3", "{s}");
        }
        let decimal = D::Decimal("2".into());
        assert!(!call("javascript", "div", Some(&decimal), &[D::int(0)]));
        assert!(call("lua", "div", Some(&decimal), &[D::int(0)]));
        assert!(!bad_decimal("python", &D::text("NaN")));
        assert!(!bad_decimal("ruby", &D::text("Infinity")));
        assert!(bad_decimal("javascript", &D::text("Infinity")));
        assert!(!binary("ruby", "/", &decimal, &D::int(0)));
        assert!(!binary("python", "%", &D::text("%s"), &D::raw("null")));
    }

    #[test]
    fn absence_and_indexes_are_language_specific() {
        assert!(get("javascript", &D::Missing, &D::text("a")));
        assert!(!get("javascript", &D::raw("{}"), &D::text("a")));
        assert!(get("python", &D::raw("{}"), &D::text("a")));
        assert!(!get("python", &D::raw(r#"{"a":null}"#), &D::text("a")));
        assert!(get("python", &D::raw("[1]"), &D::int(1)));
        assert!(!get("python", &D::raw("[1]"), &D::int(-1)));
        assert!(!get("ruby", &D::raw("[1]"), &D::int(1)));
        assert!(!get("lua", &D::raw("null"), &D::text("a")));
        assert!(call("python", "min", None, &[D::raw("[]")]));
        assert!(!call("ruby", "min", Some(&D::raw("[]")), &[]));
        assert!(call("javascript", "map", Some(&D::text("x")), &[]));
        assert!(!call("javascript", "map", Some(&D::raw("[]")), &[]));
    }

    #[test]
    fn precision_installer_preserves_bigints_and_invalid_dates_are_not_themselves_errors() {
        let big = D::Big("123456789012345678901".into());
        assert!(!call(
            "javascript",
            "JSON.stringify",
            None,
            std::slice::from_ref(&big)
        ));
        assert!(binary("javascript", "*", &big, &D::int(2)));
        assert!(!binary("javascript", "+", &big, &D::text("!")));
        let bad = D::text("not-a-date");
        assert!(!call(
            "javascript",
            "new Date",
            None,
            std::slice::from_ref(&bad)
        ));
        assert!(invalid_date("javascript", "new Date", &bad));
        assert!(!invalid_date("javascript", "new Date", &D::raw("null")));
        assert!(invalid_date("javascript", "dayjs", &D::raw("null")));
        assert!(!invalid_date("javascript", "dayjs", &D::text("3.")));
    }
}
