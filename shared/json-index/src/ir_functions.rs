//! Pure operations supported by the expression interpreter. None always means
//! "use the original runtime", including exceptional inputs and ambiguous
//! conversions. No callbacks, user-defined coercions or mutating methods.
use serde_json::Value as V;
use std::borrow::Cow;

#[path = "ir_text.rs"]
mod text;
#[path = "ir_decimal.rs"]
pub(crate) mod wide;

const SAFE: i64 = 9_007_199_254_740_991;
const MAX_PARTS: usize = 65_536;
const MAX_TEXT: usize = 8 << 20;

pub(crate) fn call(lang: &str, name: &str, receiver: Option<&V>, args: &[V]) -> Option<V> {
    if !matches!(lang, "javascript" | "typescript") {
        return other(lang, name, receiver, args);
    }
    if let Some(value) = receiver {
        return match value {
            V::String(s) => text_method(s, name, args),
            V::Array(a) => array_method(a, name, args),
            _ => None,
        };
    }
    if let Some(f) = name.strip_prefix("Math.") {
        return math(f, args);
    }
    if let Some(f) = name.strip_prefix("decimal.") {
        return decimal("javascript", f, args);
    }
    match (name, args) {
        ("regex.test", [pattern, flags, s]) => {
            pattern_op(pattern.as_str()?, flags.as_str()?, s.as_str()?, None)
        }
        ("regex.replace", [pattern, flags, s, repl]) => pattern_op(
            pattern.as_str()?,
            flags.as_str()?,
            s.as_str()?,
            Some(repl.as_str()?),
        ),
        ("Array.isArray", [v]) => Some(V::Bool(v.is_array())),
        ("Number.isFinite" | "Number.isInteger" | "Number.isSafeInteger", [v]) => {
            if !v.is_number() {
                return Some(V::Bool(false));
            }
            let value = numeric(v)?;
            Some(V::Bool(name == "Number.isFinite" || value.fract() == 0.))
        }
        ("Number.isNaN", [_]) => Some(V::Bool(false)),
        ("Number", []) => Some(V::from(0)),
        ("Number", [v]) => number(coerce(v)?),
        ("parseInt" | "Number.parseInt", [v]) => integer_prefix(v, 0),
        ("parseInt" | "Number.parseInt", [v, radix]) => integer_prefix(v, index(radix)?),
        ("parseFloat" | "Number.parseFloat", [v]) => {
            let s = v.as_str()?.trim_start_matches(js_space);
            let n = s
                .bytes()
                .take_while(|b| b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'+' | b'e' | b'E'))
                .count();
            number(s.get(..n)?.parse().ok()?)
        }
        ("String", []) => Some(V::from("")),
        ("String", [v]) => Some(V::String(string(v)?.into_owned())),
        ("Boolean", []) => Some(V::Bool(false)),
        ("Boolean", [v]) => Some(V::Bool(match v {
            V::Null => false,
            V::Bool(b) => *b,
            V::String(s) => !s.is_empty(),
            V::Number(_) => numeric(v)? != 0.,
            _ => true,
        })),
        _ => None,
    }
}

// Avoid accepting numbers materialized as BigInt or Decimal in QuickJS.
fn numeric(v: &V) -> Option<f64> {
    if let Some(i) = v.as_i64() {
        return ((-SAFE..=SAFE).contains(&i)).then_some(i as f64);
    }
    let n = v.as_number()?;
    let x = n.as_f64()?;
    if !x.is_finite() || x.abs() > SAFE as f64 {
        return None;
    }
    let raw = n.to_string();
    if raw.len() > 16 || raw.contains(['e', 'E']) {
        use crate::number::Decimal;
        if raw.len() > 128 || Decimal::parse(&raw).ok()? != Decimal::parse(&x.to_string()).ok()? {
            return None;
        }
    }
    Some(x)
}
fn number(n: f64) -> Option<V> {
    if !n.is_finite() || n.abs() > SAFE as f64 {
        return None;
    }
    Some(if n.fract() == 0. {
        V::from(n as i64)
    } else {
        V::from(n)
    })
}
fn index(v: &V) -> Option<i64> {
    let x = numeric(v)?;
    (x.fract() == 0.).then_some(x as i64)
}
fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}
pub(crate) fn string(v: &V) -> Option<Cow<'_, str>> {
    Some(match v {
        V::String(s) => Cow::Borrowed(s),
        V::Null => Cow::Borrowed("null"),
        V::Bool(true) => Cow::Borrowed("true"),
        V::Bool(false) => Cow::Borrowed("false"),
        V::Number(_) => {
            let n = numeric(v)?;
            if n == 0. {
                Cow::Borrowed("0")
            } else if n.fract() == 0. {
                Cow::Owned((n as i64).to_string())
            } else if n.abs() >= 1e-6 {
                // Match the JS nearest-even rule on shortest-decimal ties.
                let text = serde_json::to_string(&n).ok()?;
                if text.contains(['e', 'E']) {
                    return None;
                }
                Cow::Owned(text)
            } else {
                return None;
            }
        }
        _ => return None,
    })
}
fn coerce(v: &V) -> Option<f64> {
    match v {
        V::Null => Some(0.),
        V::Bool(b) => Some(*b as u8 as f64),
        V::String(s) => {
            let s = s.trim_matches(js_space);
            if s.is_empty() {
                Some(0.)
            } else {
                s.parse().ok()
            }
        }
        _ => numeric(v),
    }
}
fn integer_prefix(v: &V, radix: i64) -> Option<V> {
    let input = string(v)?;
    let mut s = input.trim_start_matches(js_space);
    let negative = s.starts_with('-');
    if s.starts_with(['-', '+']) {
        s = &s[1..]
    }
    let base = if matches!(radix, 0 | 16) && (s.starts_with("0x") || s.starts_with("0X")) {
        s = &s[2..];
        16
    } else if radix == 0 {
        10
    } else if (2..=36).contains(&radix) {
        radix as u32
    } else {
        return None;
    };
    let n = s.chars().take_while(|c| c.is_digit(base)).count();
    let value = i64::from_str_radix(s.get(..n)?, base).ok()?;
    (value <= SAFE).then(|| V::from(if negative { -value } else { value }))
}

fn math(name: &str, args: &[V]) -> Option<V> {
    if matches!(name, "min" | "max") {
        let (first, rest) = args.split_first()?;
        let mut n = numeric(first)?;
        for arg in rest {
            let value = numeric(arg)?;
            n = if name == "min" {
                n.min(value)
            } else {
                n.max(value)
            };
        }
        return number(n);
    }
    if let ("pow", [base, exponent]) = (name, args) {
        let exponent = u32::try_from(index(exponent)?).ok()?;
        let result = index(base)?.checked_pow(exponent)?;
        return ((-SAFE..=SAFE).contains(&result)).then(|| V::from(result));
    }
    let [x] = args else { return None };
    let x = numeric(x)?;
    number(match name {
        "abs" => x.abs(),
        "floor" => x.floor(),
        "ceil" => x.ceil(),
        "trunc" => x.trunc(),
        // Adding .5 before flooring loses precision near a representable half.
        "round" => {
            if x.fract() >= 0.5 || x.fract() < -0.5 {
                x.round()
            } else {
                x.trunc()
            }
        }
        "sign" => {
            if x == 0. {
                0.
            } else {
                x.signum()
            }
        }
        "sqrt" if x >= 0. => x.sqrt(),
        _ => return None,
    })
}

fn offset(i: i64, n: usize) -> usize {
    // Clamp before converting to usize since WebAssembly uses 32-bit pointers.
    if i < 0 {
        (n as i64 + i).max(0) as usize
    } else {
        i.min(n as i64) as usize
    }
}
fn bounds(args: &[V], len: usize, substring: bool) -> Option<(usize, usize)> {
    let first = args.first().map_or(Some(0), index)?;
    let last = args.get(1).map_or(Some(len as i64), index)?;
    if args.len() > 2 {
        return None;
    }
    if substring {
        let a = first.clamp(0, len as i64) as usize;
        let b = last.clamp(0, len as i64) as usize;
        Some((a.min(b), a.max(b)))
    } else {
        let a = offset(first, len);
        Some((a, offset(last, len).max(a)))
    }
}
// JS indexes UTF-16 code units. If a boundary cuts a surrogate pair the
// result cannot be represented as a Rust str, so delegate the entire row.
fn boundary(s: &str, mut pos: usize) -> Option<usize> {
    if s.is_ascii() {
        return (pos <= s.len()).then_some(pos);
    }
    for (i, c) in s.char_indices() {
        if pos == 0 {
            return Some(i);
        }
        pos = pos.checked_sub(c.len_utf16())?;
    }
    (pos == 0).then_some(s.len())
}
fn parts<'a>(iter: impl Iterator<Item = &'a str>) -> Option<V> {
    let mut list = Vec::new();
    for s in iter {
        if list.len() >= MAX_PARTS {
            return None;
        }
        list.push(V::from(s));
    }
    Some(V::Array(list))
}
fn replaced(s: &str, a: &str, b: &str, all: bool) -> Option<V> {
    if a.is_empty() {
        return None;
    }
    let count = if all { s.matches(a).count() } else { 1 };
    if b.len()
        .saturating_sub(a.len())
        .checked_mul(count)?
        .checked_add(s.len())?
        > MAX_TEXT
    {
        return None;
    }
    Some(V::String(s.replacen(a, b, count)))
}
fn text_method(s: &str, name: &str, args: &[V]) -> Option<V> {
    match (name, args) {
        ("trim", []) => Some(V::from(s.trim_matches(js_space))),
        ("trimStart" | "trimLeft", []) => Some(V::from(s.trim_start_matches(js_space))),
        ("trimEnd" | "trimRight", []) => Some(V::from(s.trim_end_matches(js_space))),
        ("toUpperCase", []) if s.is_ascii() => Some(V::String(s.to_ascii_uppercase())),
        ("toLowerCase", []) if s.is_ascii() => Some(V::String(s.to_ascii_lowercase())),
        ("startsWith", [V::String(t)]) => Some(V::Bool(s.starts_with(t))),
        ("endsWith", [V::String(t)]) => Some(V::Bool(s.ends_with(t))),
        ("includes", [V::String(t)]) => Some(V::Bool(s.contains(t))),
        ("indexOf" | "lastIndexOf", [V::String(t)]) => {
            let pos = if name == "indexOf" {
                s.find(t)
            } else {
                s.rfind(t)
            };
            Some(V::from(
                pos.map_or(-1, |i| s[..i].encode_utf16().count() as i64),
            ))
        }
        ("slice" | "substring", _) => {
            let len = s.encode_utf16().count();
            let (a, b) = bounds(args, len, name == "substring")?;
            Some(V::from(&s[boundary(s, a)?..boundary(s, b)?]))
        }
        ("at" | "charAt", [v]) => {
            let i = index(v)?;
            let len = s.encode_utf16().count() as i64;
            let i = if i < 0 && name == "at" { len + i } else { i };
            if i < 0 || i >= len {
                return (name == "charAt").then(|| V::from(""));
            }
            Some(V::from(
                &s[boundary(s, i as usize)?..boundary(s, i as usize + 1)?],
            ))
        }
        ("split", [V::String(sep)]) if !sep.is_empty() => parts(s.split(sep)),
        ("split", [V::String(_)])
            if s.len() <= MAX_PARTS && s.chars().all(|c| c.len_utf16() == 1) =>
        {
            Some(V::Array(
                s.chars().map(|c| V::String(c.to_string())).collect(),
            ))
        }
        ("replace" | "replaceAll", [V::String(a), V::String(b)]) if !b.contains('$') => {
            replaced(s, a, b, name == "replaceAll")
        }
        _ => text::js(s, name, args),
    }
}

fn array_method(items: &[V], name: &str, args: &[V]) -> Option<V> {
    if items.len() > MAX_PARTS {
        return None;
    }
    match (name, args) {
        ("slice", _) => {
            let (a, b) = bounds(args, items.len(), false)?;
            Some(V::Array(items[a..b].to_vec()))
        }
        ("at", [v]) => {
            let i = index(v)?;
            let i = if i < 0 { items.len() as i64 + i } else { i };
            items.get(usize::try_from(i).ok()?).cloned()
        }
        ("concat", args) => {
            let mut out = items.to_vec();
            for v in args {
                let slice = v
                    .as_array()
                    .map_or_else(|| std::slice::from_ref(v), Vec::as_slice);
                if out.len() + slice.len() > MAX_PARTS {
                    return None;
                }
                out.extend_from_slice(slice);
            }
            Some(V::Array(out))
        }
        ("includes" | "indexOf" | "lastIndexOf", [needle] | [needle, _])
            if !needle.is_array() && !needle.is_object() =>
        {
            let mut found = -1i64;
            if needle.is_number() {
                numeric(needle)?;
            }
            let range = if let Some(from) = args.get(1) {
                let i = index(from)?;
                if name == "lastIndexOf" {
                    let end = if i < 0 {
                        items.len() as i64 + i + 1
                    } else {
                        i + 1
                    };
                    0..end.clamp(0, items.len() as i64) as usize
                } else {
                    offset(i, items.len())..items.len()
                }
            } else {
                0..items.len()
            };
            for i in range {
                let v = &items[i];
                let same = if v.is_number() && needle.is_number() {
                    numeric(v)? == numeric(needle)?
                } else {
                    v == needle
                };
                if same {
                    found = i as i64;
                    if name != "lastIndexOf" {
                        break;
                    }
                }
            }
            Some(if name == "includes" {
                V::Bool(found >= 0)
            } else {
                V::from(found)
            })
        }
        ("join", [] | [_]) => {
            let sep = args.first().map_or(Some(","), V::as_str)?;
            let mut result = String::new();
            for (i, v) in items.iter().enumerate() {
                let text = if v.is_null() {
                    Cow::Borrowed("")
                } else {
                    string(v)?
                };
                let delimiter = if i == 0 { "" } else { sep };
                if result.len() + delimiter.len() + text.len() > MAX_TEXT {
                    return None;
                }
                result.push_str(delimiter);
                result.push_str(&text);
            }
            Some(V::String(result))
        }
        _ => None,
    }
}

// Match one bounded literal or one common character class. No backtracking,
// capture substitution or interpretation of unsupported regex operators.
fn pattern_op(pattern: &str, flags: &str, s: &str, replacement: Option<&str>) -> Option<V> {
    if !matches!(flags, "" | "i" | "ig" | "gi" | "g")
        || (replacement.is_none() && flags.contains('g'))
        || replacement.is_some_and(|r| r.contains('$'))
        || pattern.len() > 256
        || s.len() > MAX_TEXT
    {
        return None;
    }
    let left = pattern.starts_with('^');
    let right = pattern.ends_with('$');
    let body = pattern.strip_prefix('^').unwrap_or(pattern);
    let body = body.strip_suffix('$').unwrap_or(body);
    let ignore = flags.contains('i');
    if body.is_empty() || (ignore && (!body.is_ascii() || !s.is_ascii())) {
        return None;
    }
    let (atom, width) =
        if let Some((prefix, digits)) = body.strip_suffix('}').and_then(|b| b.rsplit_once('{')) {
            if digits.is_empty() || !digits.bytes().all(|d| d.is_ascii_digit()) {
                return None;
            }
            let n = digits.parse::<usize>().ok()?;
            if !(1..=256).contains(&n) {
                return None;
            }
            (prefix, n)
        } else {
            (body.strip_suffix('+').unwrap_or(body), 1)
        };
    let class: Option<fn(char) -> bool> = match atom {
        "\\d" | "[0-9]" => Some(|c| c.is_ascii_digit()),
        "\\w" => Some(|c| c.is_ascii_alphanumeric() || c == '_'),
        "\\s" => Some(js_space),
        "\\D" if s.chars().all(|c| c.len_utf16() == 1) => Some(|c| !c.is_ascii_digit()),
        "\\W" if s.chars().all(|c| c.len_utf16() == 1) => {
            Some(|c| !c.is_ascii_alphanumeric() && c != '_')
        }
        "\\S" if s.chars().all(|c| c.len_utf16() == 1) => Some(|c| !js_space(c)),
        "[A-Za-z0-9_]" | "[a-zA-Z0-9_]" => Some(|c| c.is_ascii_alphanumeric() || c == '_'),
        "[A-Za-z0-9]" | "[a-zA-Z0-9]" => Some(|c| c.is_ascii_alphanumeric()),
        "[a-fA-F0-9]" | "[0-9a-fA-F]" | "[0-9A-Fa-f]" => Some(|c| c.is_ascii_hexdigit()),
        "[a-z]" | "[A-Z]" if ignore => Some(|c| c.is_ascii_alphabetic()),
        "[a-z]" => Some(|c| c.is_ascii_lowercase()),
        "[A-Z]" => Some(|c| c.is_ascii_uppercase()),
        "[a-zA-Z]" | "[A-Za-z]" => Some(|c| c.is_ascii_alphabetic()),
        _ => None,
    };
    let mut result = String::new();
    let mut cursor = 0;
    let mut found = false;
    let mut accept = |start: usize, end: usize| -> Option<bool> {
        if left && start != 0 {
            return Some(false);
        }
        if right && end != s.len() {
            return Some(true);
        }
        found = true;
        let Some(repl) = replacement else {
            return Some(false);
        };
        if result.len() + (start - cursor) + repl.len() > MAX_TEXT {
            return None;
        }
        result.push_str(&s[cursor..start]);
        result.push_str(repl);
        cursor = end;
        Some(flags.contains('g'))
    };
    if let Some(test) = class {
        // For a fixed-width suffix start at the only possible match. Greedy
        // groups from the left could skip the suffix of an odd-length run.
        let offset = if right && width > 1 {
            s.char_indices()
                .rev()
                .nth(width - 1)
                .map_or(s.len(), |(i, _)| i)
        } else {
            0
        };
        let mut it = s[offset..].char_indices().peekable();
        while let Some((start, c)) = it.next() {
            if !test(c) {
                continue;
            }
            if body.ends_with('+') {
                while it.next_if(|(_, c)| test(*c)).is_some() {}
            } else if !(1..width).all(|_| it.next_if(|(_, c)| test(*c)).is_some()) {
                continue;
            }
            let end = it.peek().map_or(s.len(), |(i, _)| offset + *i);
            if !accept(offset + start, end)? {
                break;
            }
        }
    } else {
        if body.contains([
            '.', '*', '+', '?', '[', ']', '(', ')', '{', '}', '^', '$', '|', '\\',
        ]) {
            return None;
        }
        let lower;
        let needle;
        let (hay, pat) = if ignore {
            lower = s.to_ascii_lowercase();
            needle = body.to_ascii_lowercase();
            (lower.as_str(), needle.as_str())
        } else {
            (s, body)
        };
        if right {
            if hay.ends_with(pat) {
                accept(hay.len() - pat.len(), hay.len())?;
            }
        } else {
            for (i, _) in hay.match_indices(pat) {
                if !accept(i, i + pat.len())? {
                    break;
                }
            }
        }
    }
    if replacement.is_none() {
        return Some(V::Bool(found));
    }
    if result.len() + s.len() - cursor > MAX_TEXT {
        return None;
    }
    result.push_str(&s[cursor..]);
    Some(V::String(result))
}

// The app configures decimal.js for 80 significant digits. Stay inside that
// precision with checked i128 coefficients. Repeat division at full precision
// when the exact coefficient would overflow; Ruby has its own precision.
fn fixed(v: &V) -> Option<(i128, i32)> {
    let buf;
    let s = match v {
        V::String(s) => s.as_str(),
        V::Number(_) => {
            buf = string(v)?;
            buf.as_ref()
        }
        _ => return None,
    };
    fixed_text(s)
}
fn fixed_text(s: &str) -> Option<(i128, i32)> {
    if s.is_empty() || s.len() > 80 {
        return None;
    }
    let (mantissa, exp) = match s.split_once(['e', 'E']) {
        Some((m, e)) => (m, e.parse::<i32>().ok()?),
        None => (s, 0),
    };
    if !(-128..=128).contains(&exp) {
        return None;
    }
    let sign = if mantissa.starts_with('-') { -1i128 } else { 1 };
    let abs = mantissa.strip_prefix(['+', '-']).unwrap_or(mantissa);
    let (whole, frac) = abs.split_once('.').unwrap_or((abs, ""));
    if whole.is_empty() && frac.is_empty() {
        return None;
    }
    let mut n = 0i128;
    for c in whole.bytes().chain(frac.bytes()) {
        if !c.is_ascii_digit() {
            return None;
        }
        n = n.checked_mul(10)?.checked_add((c - b'0') as i128)?;
    }
    Some((n * sign, frac.len() as i32 - exp))
}
pub(crate) fn decimal(lang: &str, op: &str, args: &[V]) -> Option<V> {
    let left = fixed(args.first()?)?;
    let right = match args {
        [_] => None,
        [_, b] => Some(fixed(b)?),
        _ => return None,
    };
    calculate(lang, op, left, right).map(V::String)
}

pub(crate) fn decimal_str(lang: &str, op: &str, left: &str, right: Option<&str>) -> Option<String> {
    let rhs = if let Some(s) = right {
        Some(fixed_text(s)?)
    } else {
        None
    };
    calculate(lang, op, fixed_text(left)?, rhs)
}
fn calculate(
    lang: &str,
    op: &str,
    (a, sa): (i128, i32),
    right: Option<(i128, i32)>,
) -> Option<String> {
    let (mut coefficient, mut scale) = match (op, right) {
        ("from", None) => (a, sa),
        (_, Some((b, sb))) => match op {
            "plus" | "add" | "minus" | "sub" => {
                let scale = sa.max(sb);
                let x = a.checked_mul(10i128.checked_pow((scale - sa) as u32)?)?;
                let y = b.checked_mul(10i128.checked_pow((scale - sb) as u32)?)?;
                let sum = if matches!(op, "plus" | "add") {
                    x.checked_add(y)?
                } else {
                    x.checked_sub(y)?
                };
                (sum, scale)
            }
            "times" | "mul" => (a.checked_mul(b)?, sa + sb),
            "div" | "dividedBy" => {
                let (mut top, mut scale) = (a, sa - sb);
                while top.checked_rem(b)? != 0 {
                    let Some(next) = top.checked_mul(10) else {
                        if !matches!(lang, "javascript" | "typescript" | "lua" | "python") {
                            return None;
                        }
                        return wide::divide(a, b, sa - sb, lang == "python");
                    };
                    top = next;
                    scale += 1;
                }
                (top.checked_div(b)?, scale)
            }
            _ => return None,
        },
        _ => return None,
    };
    if coefficient == 0 {
        return Some("0".into());
    }
    while coefficient % 10 == 0 {
        coefficient /= 10;
        scale -= 1
    }
    Some(decimal_text(
        coefficient.unsigned_abs().to_string(),
        scale,
        coefficient < 0,
    ))
}

fn decimal_text(mut digits: String, scale: i32, negative: bool) -> String {
    let exponent = digits.len() as i32 - scale - 1;
    if !(-6..=20).contains(&exponent) {
        if digits.len() > 1 {
            digits.insert(1, '.')
        }
        digits.push_str(&format!("e{exponent:+}"));
    } else if scale <= 0 {
        digits.push_str(&"0".repeat((-scale) as usize));
    } else if exponent < 0 {
        digits = format!("0.{}{}", "0".repeat((-exponent - 1) as usize), digits);
    } else {
        digits.insert((exponent + 1) as usize, '.');
    }
    if negative {
        digits.insert(0, '-')
    }
    digits
}

fn other(lang: &str, name: &str, receiver: Option<&V>, args: &[V]) -> Option<V> {
    match (lang, receiver, name, args) {
        ("python", None, "len", [v]) | ("ruby", Some(v), "length" | "size", []) => {
            Some(V::from(match v {
                V::String(s) => s.chars().count(),
                V::Array(a) => a.len(),
                V::Object(o) => o.len(),
                _ => return None,
            }))
        }
        ("python", None, "abs", [v]) | ("ruby", Some(v), "abs", []) => {
            Some(V::from(v.as_i64()?.checked_abs()?))
        }
        ("python", Some(V::String(s)), "strip", []) if s.is_ascii() => {
            Some(V::from(s.trim_matches(|c: char| {
                c.is_ascii_whitespace() || matches!(c, '\x0b' | '\x1c'..='\x1f')
            })))
        }
        ("ruby", Some(V::String(s)), "strip", []) => {
            Some(V::from(s.trim_matches(|c: char| {
                c.is_ascii_whitespace() || matches!(c, '\x0b' | '\0')
            })))
        }
        ("php", None, "trim", [V::String(s)]) => Some(V::from(
            s.trim_matches([' ', '\t', '\n', '\r', '\0', '\x0b']),
        )),
        ("php", None, "strlen", [V::String(s)]) | ("lua", None, "string.len", [V::String(s)]) => {
            Some(V::from(s.len()))
        }
        ("php", None, "count", [V::Array(a)]) => Some(V::from(a.len())),
        ("lua", None, "utf8.len", [V::String(s)]) => Some(V::from(s.chars().count())),
        ("lua", None, "math.floor" | "math.ceil" | "math.abs" | "math.max" | "math.min", _) => {
            math(name.strip_prefix("math.")?, args)
        }
        ("lua", None, "string.lower", [V::String(s)])
        | ("php", None, "strtolower", [V::String(s)])
        | ("python", Some(V::String(s)), "lower", [])
        | ("ruby", Some(V::String(s)), "downcase", [])
            if s.is_ascii() =>
        {
            Some(V::String(s.to_ascii_lowercase()))
        }
        ("lua", None, "string.upper", [V::String(s)])
        | ("php", None, "strtoupper", [V::String(s)])
        | ("python", Some(V::String(s)), "upper", [])
        | ("ruby", Some(V::String(s)), "upcase", [])
            if s.is_ascii() =>
        {
            Some(V::String(s.to_ascii_uppercase()))
        }
        ("python", Some(V::String(s)), "startswith", [V::String(t)])
        | ("ruby", Some(V::String(s)), "start_with?", [V::String(t)])
        | ("php", None, "str_starts_with", [V::String(s), V::String(t)]) => {
            Some(V::Bool(s.starts_with(t)))
        }
        ("python", Some(V::String(s)), "endswith", [V::String(t)])
        | ("ruby", Some(V::String(s)), "end_with?", [V::String(t)])
        | ("php", None, "str_ends_with", [V::String(s), V::String(t)]) => {
            Some(V::Bool(s.ends_with(t)))
        }
        ("ruby", Some(V::String(s)), "include?", [V::String(t)])
        | ("php", None, "str_contains", [V::String(s), V::String(t)]) => {
            Some(V::Bool(s.contains(t)))
        }
        ("python", Some(V::String(s)), "replace", [V::String(a), V::String(b)]) => {
            replaced(s, a, b, true)
        }
        ("python", Some(V::String(s)), "split", [V::String(t)]) if !t.is_empty() => {
            parts(s.split(t))
        }
        ("php", None, "explode", [V::String(t), V::String(s)]) if !t.is_empty() => {
            parts(s.split(t))
        }
        ("lua", None, "string.sub", [V::String(s), a, ..]) if args.len() <= 3 && s.is_ascii() => {
            let i = index(a)?;
            let j = args.get(2).map_or(Some(s.len() as i64), index)?;
            let a = offset(if i > 0 { i - 1 } else { i }, s.len());
            let b = if j < 0 {
                (s.len() as i64 + j + 1).clamp(0, s.len() as i64) as usize
            } else {
                offset(j, s.len())
            };
            Some(V::from(&s[a..b.max(a)]))
        }
        _ => text::other(lang, receiver, name, args),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn js(name: &str, args: V) -> Option<V> {
        call("javascript", name, None, args.as_array().unwrap())
    }
    fn method(receiver: V, name: &str, args: V) -> Option<V> {
        call(
            "typescript",
            name,
            Some(&receiver),
            args.as_array().unwrap(),
        )
    }

    #[test]
    fn numeric_conversion_respects_type_and_precision() {
        for (name, args, want) in [
            ("Math.round", json!([-1.5]), json!(-1)),
            ("Math.round", json!([-1.501]), json!(-2)),
            ("Math.round", json!([0.49999999999999994]), json!(0)),
            ("Math.max", json!([1.5, -2, 10]), json!(10)),
            ("Math.floor", json!([-1.25]), json!(-2)),
            ("Math.pow", json!([2, 10]), json!(1024)),
            ("Number", json!([" \u{feff}123 "]), json!(123)),
            ("Boolean", json!([[]]), json!(true)),
            ("Number.isFinite", json!(["0"]), json!(false)),
            ("parseFloat", json!([" -1.25e2元"]), json!(-125)),
            ("parseInt", json!(["-0x10"]), json!(-16)),
            ("parseInt", json!(["0x10", 10]), json!(0)),
            ("String", json!([null]), json!("null")),
        ] {
            assert_eq!(js(name, args), Some(want), "{name}");
        }
        assert!(js("Number", json!(["33333333333333333333"])).is_none());
        assert!(js("Math.floor", json!([9007199254740993i64])).is_none());
        assert!(js("Math.sqrt", json!([-1])).is_none());
        assert!(js("parseInt", json!(["a", 1])).is_none());
    }

    #[test]
    fn strings_preserve_utf16_and_delegate_split_surrogates() {
        let s = json!("X🍵茶");
        assert_eq!(method(s.clone(), "slice", json!([1, 3])), Some(json!("🍵")));
        assert_eq!(method(s.clone(), "indexOf", json!(["茶"])), Some(json!(3)));
        assert_eq!(
            method(s.clone(), "substring", json!([3, 1])),
            Some(json!("🍵"))
        );
        assert_eq!(method(s.clone(), "slice", json!([-1])), Some(json!("茶")));
        assert_eq!(
            method(s.clone(), "slice", json!([4294967296i64])),
            Some(json!(""))
        );
        assert_eq!(
            method(s.clone(), "slice", json!([-4294967296i64])),
            Some(s.clone())
        );
        assert_eq!(method(s.clone(), "slice", json!([2])), None);
        assert_eq!(method(s, "split", json!([""])), None);
        assert_eq!(
            method(json!("\u{feff} x\u{85} "), "trim", json!([])),
            Some(json!("x\u{85}"))
        );
        assert_eq!(
            method(json!("a,b,"), "split", json!([","])),
            Some(json!(["a", "b", ""]))
        );
        assert_eq!(method(json!("a,a"), "replace", json!(["a", "$&"])), None);
        assert_eq!(
            method(json!("a,a"), "replaceAll", json!(["a", "b"])),
            Some(json!("b,b"))
        );
    }

    #[test]
    fn arrays_preserve_null_and_avoid_object_identity_assumptions() {
        let a = json!([1, null, "茶", true, 1]);
        assert_eq!(
            method(a.clone(), "join", json!(["|"])),
            Some(json!("1||茶|true|1"))
        );
        assert_eq!(
            method(a.clone(), "includes", json!([null])),
            Some(json!(true))
        );
        assert_eq!(
            method(a.clone(), "lastIndexOf", json!([1.0])),
            Some(json!(4))
        );
        assert_eq!(
            method(a.clone(), "slice", json!([-3, -1])),
            Some(json!(["茶", true]))
        );
        assert_eq!(method(a.clone(), "at", json!([-2])), Some(json!(true)));
        assert_eq!(method(a, "at", json!([8])), None);
        assert_eq!(method(json!([{}]), "includes", json!([{}])), None);
    }

    #[test]
    fn regex_anchors_runs_and_replacement_contract() {
        assert_eq!(
            js("regex.test", json!([r"^\d+$", "", "123"])),
            Some(json!(true))
        );
        assert_eq!(
            js("regex.test", json!([r"^\d+$", "", "123\n"])),
            Some(json!(false))
        );
        assert_eq!(
            js("regex.test", json!(["^ABC", "i", "abc1"])),
            Some(json!(true))
        );
        assert_eq!(
            js("regex.test", json!(["aa$", "", "aaa"])),
            Some(json!(true))
        );
        assert_eq!(
            js("regex.replace", json!([r"\s+", "g", "茶 酸\r\n奶", "-"])),
            Some(json!("茶-酸-奶"))
        );
        assert_eq!(
            js("regex.replace", json!(["[0-9]+$", "", "A10B20", "X"])),
            Some(json!("A10BX"))
        );
        assert_eq!(
            js("regex.replace", json!(["a", "gi", "AbA", "X"])),
            Some(json!("XbX"))
        );
        assert!(js("regex.test", json!(["(a+)+", "", "aa"])).is_none());
        assert!(js("regex.replace", json!(["a", "g", "aaa", "$&"])).is_none());
        assert!(js("regex.test", json!(["a", "g", "aaa"])).is_none());
    }

    #[test]
    fn exact_money_and_decimal_notation() {
        for (op, args, want) in [
            ("plus", json!(["0.1", "0.2"]), "0.3"),
            ("times", json!(["123.45", 100]), "12345"),
            (
                "minus",
                json!(["33333333333333333333", "0.01"]),
                "33333333333333333332.99",
            ),
            ("div", json!(["-1", "8"]), "-0.125"),
            ("div", json!(["1", "10000000"]), "1e-7"),
            ("from", json!(["1e-6"]), "0.000001"),
            ("from", json!(["-0"]), "0"),
            ("from", json!(["-1234e18"]), "-1.234e+21"),
        ] {
            assert_eq!(js(&format!("decimal.{op}"), args), Some(V::from(want)));
        }
        assert_eq!(
            js("decimal.div", json!(["1", "3"])),
            Some(V::from(format!("0.{}", "3".repeat(80))))
        );
        for args in [
            json!(["1", "0"]),
            json!(["1", "-"]),
            json!(["1", "1e100000"]),
        ] {
            assert_eq!(js("decimal.div", args), None);
        }
    }

    #[test]
    fn languages_do_not_share_ambiguous_units_or_method_names() {
        let text = json!("🍵茶");
        assert_eq!(
            call("lua", "string.len", None, std::slice::from_ref(&text)),
            Some(json!(7))
        );
        assert_eq!(
            call("lua", "utf8.len", None, std::slice::from_ref(&text)),
            Some(json!(2))
        );
        assert_eq!(
            call("php", "strlen", None, std::slice::from_ref(&text)),
            Some(json!(7))
        );
        assert_eq!(call("ruby", "size", Some(&text), &[]), Some(json!(2)));
        assert_eq!(
            call("python", "len", None, std::slice::from_ref(&text)),
            Some(json!(2))
        );
        assert_eq!(call("python", "Math.floor", None, &[json!(1)]), None);
        assert_eq!(
            call(
                "lua",
                "string.sub",
                None,
                &[json!("abcd"), json!(-3), json!(-2)]
            ),
            Some(json!("bc"))
        );
    }
}
