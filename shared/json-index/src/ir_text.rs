// Non-mutating text operations. Keep indexes in the language's native units;
// e.g. a JS pad length counts UTF-16 code units, while Lua indexes raw bytes.
use super::{boundary, index, parts, replaced, string, MAX_TEXT, V};

fn repeat(text: &str, times: i64, sep: &str) -> Option<V> {
    let times = usize::try_from(times).ok()?;
    let size = text
        .len()
        .checked_mul(times)?
        .checked_add(sep.len().checked_mul(times.saturating_sub(1))?)?;
    if size > MAX_TEXT {
        return None;
    }
    if size == 0 {
        return Some(V::from(""));
    }
    if sep.is_empty() {
        return Some(V::String(text.repeat(times)));
    }
    let mut buf = String::with_capacity(size);
    for i in 0..times {
        if i > 0 {
            buf.push_str(sep);
        }
        buf.push_str(text);
    }
    Some(V::String(buf))
}

fn pad(text: &str, start: bool, target: i64, fill: &str) -> Option<V> {
    let len = text.encode_utf16().count() as i64;
    if target <= len || fill.is_empty() {
        return Some(V::from(text));
    }
    let extra = usize::try_from(target - len).ok()?;
    let units = fill.encode_utf16().count();
    let count = extra / units;
    let tail = boundary(fill, extra % units)?;
    let size = fill
        .len()
        .checked_mul(count)?
        .checked_add(tail + text.len())?;
    if size > MAX_TEXT {
        return None;
    }
    let mut out = String::with_capacity(size);
    if !start {
        out.push_str(text);
    }
    for _ in 0..count {
        out.push_str(fill);
    }
    out.push_str(&fill[..tail]);
    if start {
        out.push_str(text);
    }
    Some(V::String(out))
}

pub(super) fn js(s: &str, name: &str, args: &[V]) -> Option<V> {
    match (name, args) {
        ("repeat", [times]) => repeat(s, index(times)?, ""),
        ("concat", args) => {
            let mut out = s.to_string();
            for v in args {
                let value = string(v)?;
                if out.len() + value.len() > MAX_TEXT {
                    return None;
                }
                out.push_str(&value);
            }
            Some(V::String(out))
        }
        ("padStart" | "padEnd", [width] | [width, _]) => pad(
            s,
            name == "padStart",
            index(width)?,
            args.get(1).map_or(Some(" "), V::as_str)?,
        ),
        ("charCodeAt" | "codePointAt", [] | [_]) => {
            let i = usize::try_from(args.first().map_or(Some(0), index)?).ok()?;
            let mut units = s.encode_utf16().skip(i);
            let n = u32::from(units.next()?);
            if name == "codePointAt" && (0xd800..=0xdbff).contains(&n) {
                let low = u32::from(units.next()?);
                Some(V::from(0x10000 + ((n - 0xd800) << 10) + (low - 0xdc00)))
            } else {
                Some(V::from(n))
            }
        }
        ("includes" | "indexOf" | "startsWith" | "endsWith", [V::String(needle), position]) => {
            let i = index(position)?.clamp(0, s.encode_utf16().count() as i64) as usize;
            let (head, tail) = s.split_at(boundary(s, i)?);
            match name {
                "startsWith" => Some(V::Bool(tail.starts_with(needle))),
                "endsWith" => Some(V::Bool(head.ends_with(needle))),
                "includes" => Some(V::Bool(tail.contains(needle))),
                _ => {
                    Some(V::from(tail.find(needle).map_or(-1, |p| {
                        (i + tail[..p].encode_utf16().count()) as i64
                    })))
                }
            }
        }
        ("split", [V::String(sep), limit]) if !sep.is_empty() => {
            let count = u32::try_from(index(limit)?).ok()?;
            parts(s.split(sep).take(count as usize))
        }
        _ => None,
    }
}

// Lua's string.format uses C printf semantics. Handle fixed integer widths,
// %s and %% here. Precision, floating-point and locale-sensitive forms delegate.
fn lua_format(mut pattern: &str, args: &[V]) -> Option<V> {
    if pattern.len() > 1024 || pattern.contains('\0') {
        return None;
    }
    let mut args = args.iter();
    let mut out = String::new();
    while let Some((literal, rest)) = pattern.split_once('%') {
        if out.len() + literal.len() > MAX_TEXT {
            return None;
        }
        out.push_str(literal);
        if let Some(tail) = rest.strip_prefix('%') {
            out.push('%');
            pattern = tail;
            continue;
        }
        let arg = args.next()?;
        if let Some(tail) = rest.strip_prefix('s') {
            let text = arg.as_str()?;
            if text.contains('\0') || out.len() + text.len() > MAX_TEXT {
                return None;
            }
            out.push_str(text);
            pattern = tail;
            continue;
        }
        let zero = rest.starts_with('0');
        let body = rest.strip_prefix('0').unwrap_or(rest);
        let len = body.bytes().take_while(u8::is_ascii_digit).count();
        if len > 2 || body.starts_with('0') {
            return None;
        }
        let width = if len == 0 {
            0
        } else {
            body[..len].parse::<usize>().ok()?
        };
        let i = index(arg)?;
        let digit = match body.as_bytes().get(len)? {
            b'd' | b'i' => i.to_string(),
            b'x' if i >= 0 => format!("{i:x}"),
            b'X' if i >= 0 => format!("{i:X}"),
            _ => return None,
        };
        let fill = width.saturating_sub(digit.len());
        if out.len() + digit.len() + fill > MAX_TEXT {
            return None;
        }
        if zero && i < 0 {
            out.push('-');
        }
        out.push_str(&if zero { "0" } else { " " }.repeat(fill));
        out.push_str(if zero {
            digit.trim_start_matches('-')
        } else {
            &digit
        });
        pattern = &body[len + 1..];
    }
    if out.len() + pattern.len() > MAX_TEXT {
        return None;
    }
    out.push_str(pattern);
    Some(V::String(out))
}

pub(super) fn other(lang: &str, receiver: Option<&V>, name: &str, args: &[V]) -> Option<V> {
    match (lang, receiver, name, args) {
        ("lua", None, "array", []) => Some(V::Array(Vec::new())),
        ("lua", None, "utf8.char", args) => {
            let mut buf = String::new();
            for v in args {
                buf.push(char::from_u32(u32::try_from(index(v)?).ok()?)?);
            }
            Some(V::String(buf))
        }
        ("lua", None, "utf8.codepoint", [V::String(s)] | [V::String(s), _]) => {
            let i = args.get(1).map_or(Some(1), index)?;
            let pos = if i < 0 { s.len() as i64 + i } else { i - 1 };
            let c = s.get(usize::try_from(pos).ok()?..)?.chars().next()?;
            Some(V::from(c as u32))
        }
        ("lua", None, "string.rep", [V::String(s), times] | [V::String(s), times, _]) => repeat(
            s,
            index(times)?.max(0),
            args.get(2).map_or(Some(""), V::as_str)?,
        ),
        ("lua", None, "string.format", [V::String(pattern), rest @ ..]) => {
            lua_format(pattern, rest)
        }
        (
            "lua",
            None,
            "string.gsub",
            [V::String(text), V::String(pattern), V::String(replacement)],
        ) if !pattern.contains([
            '^', '$', '(', ')', '%', '.', '[', ']', '*', '+', '-', '?', '\0',
        ]) && !replacement.contains(['%', '\0']) =>
        {
            replaced(text, pattern, replacement, true)
        }
        ("php", None, "str_repeat", [V::String(s), times]) => repeat(s, index(times)?, ""),
        ("php", None, "str_replace", [V::String(search), V::String(repl), V::String(s)]) => {
            replaced(s, search, repl, true)
        }
        ("php", None, "strpos", [V::String(s), V::String(t)]) => {
            Some(s.find(t).map_or(V::Bool(false), V::from))
        }
        ("php", None, "ltrim" | "rtrim", [V::String(s)]) => {
            let trim = [' ', '\t', '\n', '\r', '\0', '\x0b'];
            Some(V::from(if name == "ltrim" {
                s.trim_start_matches(trim)
            } else {
                s.trim_end_matches(trim)
            }))
        }
        ("python", Some(V::String(s)), "find" | "rfind", [V::String(t)]) => {
            let pos = if name == "find" {
                s.find(t)
            } else {
                s.rfind(t)
            };
            Some(V::from(pos.map_or(-1, |i| s[..i].chars().count() as i64)))
        }
        ("python", Some(V::String(s)), "count", [V::String(t)]) => {
            Some(V::from(s.matches(t).count()))
        }
        ("python", Some(V::String(s)), "removeprefix", [V::String(t)])
        | ("ruby", Some(V::String(s)), "delete_prefix", [V::String(t)]) => {
            Some(V::from(s.strip_prefix(t).unwrap_or(s)))
        }
        ("python", Some(V::String(s)), "removesuffix", [V::String(t)])
        | ("ruby", Some(V::String(s)), "delete_suffix", [V::String(t)]) => {
            Some(V::from(s.strip_suffix(t).unwrap_or(s)))
        }
        ("ruby", Some(V::String(s)), "reverse", []) => {
            Some(V::from(s.chars().rev().collect::<String>()))
        }
        _ => None,
    }
}
