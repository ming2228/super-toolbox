// Language-specific operations. In particular, a decimal constructor never
// accepts a host float in lieu of the value the sandbox would have received.
use super::{ir_functions, D, MAX_BYTES};
use crate::ir_functions::wide::{places, rounded, Rounding};
use crate::number::Decimal;

fn decimal_arg(lang: &str, x: &D, allow_string: bool) -> Option<String> {
    if let D::Decimal(n) = x {
        return Some(n.clone());
    }
    let raw = x.json()?;
    if lang == "lua" && !raw.starts_with('"') {
        raw.parse::<i64>().ok()?;
    }
    let text = if raw.starts_with('"') && allow_string {
        x.string()?
    } else {
        if raw.contains(['.', 'e', 'E']) && !matches!(lang, "python" | "ruby" | "php") {
            return None;
        }
        raw.to_string()
    };
    // PHP also requires a JSON number. Restrict other dialects to that
    // intersection to avoid accepting prefixes, whitespace or NaN.
    if text.len() > 80
        || !text.starts_with(|c: char| c == '-' || c.is_ascii_digit())
        || serde_json::from_str::<&serde_json::value::RawValue>(&text)
            .ok()?
            .get()
            != text
    {
        return None;
    }
    Some(text)
}
fn exact(lang: &str, op: &str, left: String, right: Option<String>) -> Option<D> {
    ir_functions::decimal_str(lang, op, &left, right.as_deref()).map(D::Decimal)
}
fn decimal_input(lang: &str, x: &D) -> Option<String> {
    if let D::Decimal(s) = x {
        return Some(s.clone());
    }
    let raw = if lang == "lua" {
        decimal_arg(lang, x, true)?
    } else {
        x.plain()?
    };
    let D::Decimal(n) = exact(lang, "from", raw, None)? else {
        return None;
    };
    Some(n)
}

pub(super) fn invoke(lang: &str, name: &str, r: Option<&D>, args: &[D]) -> Option<D> {
    match (lang, name, r, args) {
        // All JSON map keys are strings. Evaluate the optional default before
        // lookup (Python evaluates call arguments even when the key exists).
        ("python", "get", Some(v), [key, default @ ..]) if default.len() <= 1 => {
            let name = key.string()?;
            let mut found = None;
            super::field_edits::fields(v.json()?, |k, _, raw| {
                if name == k {
                    found = Some(D::raw(raw))
                }
                Some(())
            })?;
            Some(
                found
                    .or_else(|| default.first().cloned())
                    .unwrap_or_else(|| D::raw("null")),
            )
        }
        ("ruby", "JSON.parse", None, [v])
        | ("python", "json.loads", None, [v])
        | ("php", "json_decode_exact", None, [v]) => {
            let raw = v.json()?;
            if !raw.starts_with('"') {
                return None;
            }
            let parsed = super::parse_field::required(raw, lang)?;
            // Standard Python/Ruby JSON decoders create binary floats.
            // Only a subset of those is interchangeable with input Decimal.
            if lang != "php"
                && (raw.contains('.')
                    || raw
                        .as_bytes()
                        .windows(2)
                        .any(|w| w[0].is_ascii_digit() && matches!(w[1], b'e' | b'E')))
            {
                return None;
            }
            Some(D::raw(&parsed))
        }
        ("ruby", "gsub", Some(v), [pat, repl]) => {
            let (s, p, replacement) = (v.string()?, pat.string()?, repl.string()?);
            if p.is_empty()
                || replacement.contains('\\')
                || s.matches(&p).count().checked_mul(replacement.len())? + s.len() > MAX_BYTES
            {
                return None;
            }
            Some(D::text(&s.replace(&p, &replacement)))
        }
        ("python", "__ir_re_sub", None, [pat, repl, v])
        | ("php", "preg_replace", None, [pat, repl, v])
        | ("ruby", "__ir_gsub", None, [v, pat, repl])
        | ("lua", "string.gsub", None, [v, pat, repl]) => {
            let (p, s, replacement) = (pat.string()?, v.string()?, repl.string()?);
            let pattern = if lang == "php" {
                p.strip_prefix('/')?.strip_suffix('/')?
            } else {
                &p
            };
            // Common subset of re, PCRE, Ruby regex and Lua patterns.
            if !matches!(
                pattern,
                "[0-9]+" | "[a-z]+" | "[A-Z]+" | "[a-zA-Z]+" | "[A-Za-z]+"
            ) || replacement.contains(['%', '$', '\\'])
                || s.contains('\0')
            {
                return None;
            }
            super::literal(ir_functions::call(
                "javascript",
                "regex.replace",
                None,
                &[pattern.into(), "g".into(), s.into(), replacement.into()],
            )?)
        }
        ("python", "Decimal", None, [x]) => {
            // Python quantize uses the exponent of its argument. Preserve the
            // trailing zeroes of Decimal("0.010"), even though 0.01 is equal.
            let raw = decimal_arg(lang, x, true)?;
            exact(lang, "from", raw.clone(), None)?;
            Some(D::Decimal(raw))
        }
        ("ruby", "BigDecimal", None, [x]) | ("php" | "lua", "decimal", None, [x]) => {
            exact(lang, "from", decimal_arg(lang, x, true)?, None)
        }
        ("php", "add" | "sub" | "mul", Some(D::Decimal(n)), [x])
        | ("lua", "plus" | "minus" | "times" | "div", Some(D::Decimal(n)), [x]) => {
            exact(lang, name, n.clone(), Some(decimal_arg(lang, x, true)?))
        }
        ("lua", "eq" | "lt" | "gt", Some(D::Decimal(n)), [x])
        | (
            "javascript" | "typescript",
            "eq" | "lt" | "gt" | "lte" | "gte" | "cmp",
            Some(D::Decimal(n)),
            [x],
        ) => {
            let b = decimal_input(lang, x)?;
            let cmp = Decimal::parse(n).ok()?.cmp(&Decimal::parse(&b).ok()?);
            if name == "cmp" {
                return Some(D::int(cmp as i64));
            }
            Some(D::boolean(match name {
                "lte" => cmp.is_le(),
                "gte" => cmp.is_ge(),
                "eq" => cmp.is_eq(),
                "lt" => cmp.is_lt(),
                _ => cmp.is_gt(),
            }))
        }
        ("javascript" | "typescript" | "lua", "toFixed", Some(D::Decimal(n)), [digits]) => {
            let digits = i32::try_from(integer(lang, digits)?).ok()?;
            if digits < 0 {
                return None;
            }
            Some(D::text(&rounded(n, digits, Rounding::Fixed)?))
        }
        ("javascript" | "typescript", "toFixed", Some(D::Decimal(n)), []) => {
            Some(D::text(&rounded(n, places(n)?.max(0), Rounding::Fixed)?))
        }
        (
            "javascript" | "typescript",
            "Decimal.sum" | "Decimal.min" | "Decimal.max",
            None,
            [first, rest @ ..],
        ) => {
            let mut result = decimal_input(lang, first)?;
            for item in rest {
                let next = decimal_input(lang, item)?;
                if name == "Decimal.sum" {
                    let D::Decimal(sum) = exact(lang, "plus", result, Some(next))? else {
                        return None;
                    };
                    result = sum;
                } else {
                    let cmp = Decimal::parse(&next)
                        .ok()?
                        .cmp(&Decimal::parse(&result).ok()?);
                    if name == "Decimal.max" && cmp.is_gt() || name == "Decimal.min" && cmp.is_lt()
                    {
                        result = next;
                    }
                }
            }
            Some(D::Decimal(result))
        }
        ("python", "quantize", Some(D::Decimal(n)), [D::Decimal(unit)]) => {
            Some(D::Decimal(rounded(n, places(unit)?, Rounding::Python)?))
        }
        ("ruby", "round", Some(D::Decimal(n)), [digits]) => {
            let digits = i32::try_from(integer(lang, digits)?).ok()?;
            Some(D::Decimal(rounded(n, digits, Rounding::Ruby)?))
        }
        ("python", "is_finite", Some(D::Decimal(_)), []) => Some(D::boolean(true)),
        ("ruby", "abs", Some(D::Decimal(n)), []) | ("python", "abs", None, [D::Decimal(n)]) => {
            Some(D::Decimal(n.trim_start_matches('-').into()))
        }
        ("lua", "os.difftime", None, [end, start]) => {
            // Wasmoon returns a Lua float. Only exact integer seconds are
            // interchangeable with the JSON number emitted by luaFloat.
            let seconds = |v: &D| {
                let n = integer(lang, v)?;
                (n.unsigned_abs() <= super::SAFE as u128).then_some(n)
            };
            D::numeric((seconds(end)? - seconds(start)?) as f64)
        }
        ("lua", "os.date", None, [fmt, stamp]) => Some(D::text(&crate::ir_time::format(
            lang,
            &fmt.string()?,
            i64::try_from(integer(lang, stamp)?).ok()?,
        )?)),
        (_, "__ir_utc", None, [fmt, stamp]) => Some(D::text(&crate::ir_time::format(
            lang,
            &fmt.string()?,
            stamp.json()?.parse().ok()?,
        )?)),
        ("python", "int", None, [v])
        | ("lua", "tonumber", None, [v])
        | ("php", "intval", None, [v])
        | ("ruby", "to_i", Some(v), []) => {
            if matches!(v, D::Decimal(_)) {
                return None;
            }
            let n = decimal_arg(lang, v, true)?.parse::<i64>().ok()?;
            if lang == "php" {
                i32::try_from(n).ok()?;
            }
            Some(D::int(n))
        }
        ("python", "str", None, [v])
        | ("lua", "tostring", None, [v])
        | ("php", "strval", None, [v])
        | ("ruby", "to_s", Some(v), []) => {
            if v.json()?.starts_with('"') {
                return Some(v.clone());
            }
            let n = integer(lang, v)?;
            Some(D::text(&n.to_string()))
        }
        ("python", "round", None, [v])
        | ("ruby", "round" | "floor" | "ceil", Some(v), [])
        | ("php", "abs", None, [v]) => {
            let x = integer(lang, v)?;
            Some(D::raw(
                &if name == "abs" { x.checked_abs()? } else { x }.to_string(),
            ))
        }
        _ => None,
    }
}
fn integer(lang: &str, v: &D) -> Option<i128> {
    let n = match v {
        D::Int(i, ..) => *i as i128,
        D::Raw(raw) => raw.parse::<i128>().ok()?,
        _ => return None,
    };
    match lang {
        "php" => {
            i32::try_from(n).ok()?;
        }
        "lua" => {
            i64::try_from(n).ok()?;
        }
        _ => {}
    }
    Some(n)
}
pub(super) fn truth(lang: &str, v: &D) -> Option<bool> {
    if matches!(lang, "javascript" | "typescript") {
        return v.truth();
    }
    let s = v.json()?;
    if lang == "lua" {
        return Some(s != "false");
    } // JSON null is the sandbox's sentinel table.
    if lang == "ruby" {
        return Some(!matches!(s, "false" | "null"));
    }
    if matches!(v, D::Decimal(_)) && lang == "php" {
        return Some(true);
    }
    if matches!(s, "false" | "null" | "\"\"") {
        return Some(false);
    }
    if s.starts_with('"') {
        return Some(lang != "php" || v.string()? != "0");
    }
    if s.starts_with('[') {
        return Some(s[1..].trim() != "]");
    }
    if s.starts_with('{') {
        return Some(lang == "php" || s[1..].trim() != "}");
    }
    if s == "true" {
        return Some(true);
    }
    if lang == "php" && integer(lang, v).is_none() {
        return None;
    }
    Some(Decimal::parse(s).ok()? != Decimal::parse("0").ok()?)
}
pub(super) fn binary(lang: &str, op: &str, a: &D, b: &D) -> Option<D> {
    if matches!(lang, "javascript" | "typescript") {
        return super::binary(op, a, b);
    }
    let (l, r) = (a.json()?, b.json()?);
    if op == "in" && lang == "python" {
        if r.starts_with('"') {
            return Some(D::boolean(b.string()?.contains(&a.string()?)));
        }
        if r.starts_with('[') {
            for t in super::array(r)? {
                if binary(lang, "==", a, &D::raw(t.get()))?.json() == Some("true") {
                    return Some(D::boolean(true));
                }
            }
            return Some(D::boolean(false));
        }
        return None;
    }
    if matches!(
        op,
        "==" | "!=" | "===" | "!==" | "~=" | "<" | ">" | "<=" | ">="
    ) {
        let eq = matches!(op, "==" | "!=" | "===" | "!==" | "~=");
        let cmp = if l.starts_with('"') && r.starts_with('"') {
            if lang == "php" && !matches!(op, "===" | "!==") {
                return None;
            }
            a.string()?.cmp(&b.string()?)
        } else if eq
            && (l == "null"
                || r == "null"
                || matches!(l, "true" | "false") && matches!(r, "true" | "false"))
        {
            if lang == "php" && !matches!(op, "===" | "!==") {
                return None;
            }
            l.cmp(r)
        } else {
            if lang == "php" {
                integer(lang, a)?;
                integer(lang, b)?;
            }
            if lang == "lua" && eq && matches!(a, D::Decimal(_)) != matches!(b, D::Decimal(_)) {
                return None;
            }
            Decimal::parse(&decimal_arg(lang, a, false)?)
                .ok()?
                .cmp(&Decimal::parse(&decimal_arg(lang, b, false)?).ok()?)
        };
        return Some(D::boolean(match op {
            "==" | "===" => cmp.is_eq(),
            "!=" | "!==" | "~=" => !cmp.is_eq(),
            "<" => cmp.is_lt(),
            ">" => cmp.is_gt(),
            "<=" => cmp.is_le(),
            _ => cmp.is_ge(),
        }));
    }
    if op == "+"
        && matches!(lang, "ruby" | "python")
        && l.starts_with('"')
        && r.starts_with('"')
        && l.len() + r.len() <= MAX_BYTES
    {
        return Some(D::text(&(a.string()? + &b.string()?)));
    }
    if matches!(a, D::Decimal(_))
        || matches!(b, D::Decimal(_))
        || matches!(lang, "python" | "ruby")
            && (l.contains(['.', 'e', 'E']) || r.contains(['.', 'e', 'E']))
    {
        if lang == "php" {
            return None;
        }
        let method = match op {
            "+" => "plus",
            "-" => "minus",
            "*" => "times",
            "/" => "div",
            _ => return None,
        };
        return exact(
            lang,
            method,
            decimal_arg(lang, a, false)?,
            Some(decimal_arg(lang, b, false)?),
        );
    }
    let x = integer(lang, a)?;
    let y = integer(lang, b)?;
    let n = match op {
        "+" => x.checked_add(y)?,
        "-" => x.checked_sub(y)?,
        "*" => x.checked_mul(y)?,
        "/" if lang == "ruby" => x
            .checked_div(y)?
            .checked_sub(i128::from((x < 0) != (y < 0) && x.checked_rem(y)? != 0))?,
        "/" if x.unsigned_abs() <= super::SAFE as u128
            && y.unsigned_abs() <= super::SAFE as u128 =>
        {
            return D::numeric(x as f64 / y as f64)
        }
        "%" => {
            let rem = x.checked_rem(y)?;
            if lang != "php" && rem != 0 && (x < 0) != (y < 0) {
                rem.checked_add(y)?
            } else {
                rem
            }
        }
        _ => return None,
    };
    let res = if let Ok(i) = i64::try_from(n) {
        D::int(i)
    } else {
        D::raw(&n.to_string())
    };
    integer(lang, &res)?;
    Some(res)
}
