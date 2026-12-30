//! Fast path for "try { item.field = JSON.parse(item.field) } catch {} return item".
//! Only the selected string is parsed again. Stream has validated the outer
//! member. The inner value must be validated separately before copying tokens.
use crate::expr;
use serde_json::value::RawValue;
use std::{borrow::Cow, collections::HashSet};

pub(super) fn compile(code: &str, object: bool) -> Option<(String, String, String)> {
    if code.len() > 4096 || code.contains(['\u{2028}', '\u{2029}']) {
        return None;
    }
    let code = code.trim().trim_end_matches(';').trim_end();
    let root = if object { "value" } else { "item" };
    // Do not allow a line break after return (automatic semicolon insertion).
    let prefix = code.strip_suffix(root)?;
    if !prefix.ends_with([' ', '\t']) {
        return None;
    }
    let body = prefix
        .trim_end_matches([' ', '\t'])
        .strip_suffix("return")?;
    let (head, tail) = body.split_once("catch")?;
    let (binding, recovery) = tail.trim_end().strip_suffix('}')?.split_once('{')?;
    let binding = binding.trim();
    if !binding.is_empty() {
        let name = binding.strip_prefix('(')?.strip_suffix(')')?.trim();
        if !ident(name) || reserved(name) || name == root || name == "undefined" {
            return None;
        }
    }
    let normalized = head.replace(['\n', '\r'], " ");
    let tokens = expr::lex(&normalized).ok()?;
    let ["try", "{", lhs, ".", field, "=", "JSON", ".", "parse", "(", rhs, ".", arg, ")", tail @ ..] =
        tokens.as_slice()
    else {
        return None;
    };
    let tail = tail.strip_prefix(&[";"]).unwrap_or(tail);
    if tail != ["}"] {
        return None;
    }
    if *lhs != root || *rhs != root || !ident(arg) || !ident(field) || *field == "__proto__" {
        return None;
    }
    Some((
        field.to_string(),
        arg.to_string(),
        recovery.trim().to_owned(),
    ))
}

fn ident(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_' || c == '$')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$')
}

fn reserved(name: &str) -> bool {
    "break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public arguments eval await"
      .split_ascii_whitespace().any(|k|k==name)
}

pub(super) fn rewrite(raw: &str, field: &str, out: &mut Vec<u8>) -> Option<()> {
    if !raw.starts_with('{') {
        return None;
    }
    let mut cursor = raw;
    write_value(&mut cursor, Some(field), false, 0, out)?;
    cursor.is_empty().then_some(())
}

// Outer None requests language fallback. Inner None means parsing threw
// and the caller must run the compiled recovery branch.
pub(super) fn decode(raw: &str, lang: &str) -> Option<Option<String>> {
    let text: String = serde_json::from_str(raw).ok()?;
    // Conservative upper bound on the number of nodes, including separators
    // that happen to be inside strings. Large inputs go through Lua's limits.
    if lang == "lua"
        && text
            .bytes()
            .filter(|b| matches!(b, b',' | b'[' | b'{'))
            .take(32768)
            .count()
            >= 32768
    {
        return None;
    }
    // PHP object keys beginning with NUL are rejected by json_decode.
    if lang == "php" && text.contains(r"\u0000") {
        return None;
    }
    let Ok(value) = serde_json::from_str::<&RawValue>(&text) else {
        // A strict JSON failure need not mean an exception in another parser.
        // Delegate dialect extensions and ambiguous Unicode to that engine.
        let prefix = text.trim_start().chars().next();
        if lang != "lua"
            && !matches!(
                prefix,
                Some(
                    '{' | '[' | '"' | '-' | '0'
                        ..='9' | 't' | 'f' | 'n' | 'N' | 'I' | '/' | '\u{feff}'
                )
            )
        {
            return Some(None);
        }
        if text.contains(r"\u")
            || text.contains('\u{feff}')
            || (lang == "python" && (text.contains("NaN") || text.contains("Infinity")))
            || (lang == "ruby" && text.contains(['/', '\\']))
            || (lang == "lua"
                && text
                    .bytes()
                    .filter(|b| matches!(b, b'[' | b'{'))
                    .take(129)
                    .count()
                    > 128)
        {
            return None;
        }
        return Some(None);
    };
    let mut decoded = value.get();
    let mut out = Vec::new();
    write_value(&mut decoded, None, true, 1, &mut out)?;
    if !decoded.is_empty() {
        return None;
    }
    Some(Some(String::from_utf8(out).ok()?))
}

fn string<'a>(cursor: &mut &'a str) -> Option<Cow<'a, str>> {
    let raw = *cursor;
    if !raw.starts_with('"') {
        return None;
    }
    let mut i = 1;
    let mut escapes = false;
    loop {
        match raw.as_bytes().get(i)? {
            b'"' => break,
            b'\\' => {
                escapes = true;
                i += 1;
            }
            _ => (),
        }
        i += 1;
    }
    *cursor = &raw[i + 1..];
    if escapes {
        Some(Cow::Owned(serde_json::from_str(&raw[..=i]).ok()?))
    } else {
        Some(Cow::Borrowed(&raw[1..i]))
    }
}

fn quote(out: &mut Vec<u8>, s: &Cow<'_, str>) -> Option<()> {
    if matches!(s, Cow::Borrowed(_)) {
        out.push(b'"');
        out.extend_from_slice(s.as_bytes());
        out.push(b'"');
    } else {
        serde_json::to_writer(out, s.as_ref()).ok()?;
    }
    Some(())
}

// Normalize harmless trailing zeros. Leave unsupported exponents and very
// small fractions to the precision runtime rather than changing notation.
fn number(s: &str) -> Option<&str> {
    if s.contains(['e', 'E']) {
        return None;
    }
    let mut token = s;
    if let Some((int, _)) = s.split_once('.') {
        let int = int.trim_start_matches('-');
        if int.len() > 15 || int == "0" && s.contains("0.000000") {
            return None;
        }
        token = s.trim_end_matches('0').trim_end_matches('.');
        if token != s && token.len() > 16 {
            return None;
        }
    }
    Some(if token == "-0" { "0" } else { token })
}

fn write_value(
    cursor: &mut &str,
    field: Option<&str>,
    inner: bool,
    depth: usize,
    out: &mut Vec<u8>,
) -> Option<()> {
    if depth > 96 {
        return None;
    }
    let raw = cursor.trim_start();
    *cursor = raw;
    let first = *raw.as_bytes().first()?;
    if first == b'"' {
        return quote(out, &string(cursor)?);
    }
    if !matches!(first, b'{' | b'[') {
        let n = raw
            .bytes()
            .take_while(|b| !b.is_ascii_whitespace() && !matches!(b, b',' | b']' | b'}'))
            .count();
        if n == 0 {
            return None;
        }
        let token = &raw[..n];
        *cursor = &raw[n..];
        let token = if first == b'-' || first.is_ascii_digit() {
            number(token)?
        } else {
            token
        };
        out.extend_from_slice(token.as_bytes());
        return Some(());
    }
    let object = first == b'{';
    let close = if object { b'}' } else { b']' };
    out.push(first);
    *cursor = raw[1..].trim_start();
    let mut seen = HashSet::new();
    while *cursor.as_bytes().first()? != close {
        let mut selected = false;
        if object {
            let key = string(cursor)?;
            // JavaScript reorders integer-index keys. Dynamic parsing also
            // handles duplicate keys (last wins) in the embedded string.
            if key == "__proto__" || key == "isLosslessNumber" || key.parse::<u32>().is_ok() {
                return None;
            }
            selected = field == Some(key.as_ref());
            quote(out, &key)?;
            if inner && (seen.len() >= 65536 || !seen.insert(key)) {
                return None;
            }
            out.push(b':');
            *cursor = cursor.trim_start().strip_prefix(':')?.trim_start();
        }
        if selected && cursor.starts_with('"') {
            let text = string(cursor)?;
            if let Ok(value) = serde_json::from_str::<&RawValue>(&text) {
                let mut decoded = value.get();
                write_value(&mut decoded, None, true, depth + 1, out)?;
                if !decoded.is_empty() {
                    return None;
                }
            } else {
                // Empty catch leaves the exact original string in place.
                quote(out, &text)?;
            }
        } else {
            // Arrays have a special ToString conversion in JS. Let the
            // sandbox handle it except for [], which converts to "".
            if selected && cursor.starts_with('[') && !cursor[1..].trim_start().starts_with(']') {
                return None;
            }
            write_value(cursor, None, inner, depth + 1, out)?;
        }
        *cursor = cursor.trim_start();
        if *cursor.as_bytes().first()? == close {
            break;
        }
        *cursor = cursor.strip_prefix(',')?.trim_start();
        out.push(b',');
    }
    *cursor = &cursor[1..];
    out.push(close);
    Some(())
}

#[cfg(test)]
mod tests {
    use crate::TransformPlan;
    const SCRIPT:&str="try {\n  item.properties = JSON.parse(item.properties)\n} catch (error) {\n  \n}\nreturn item";
    #[test]
    fn guarded_parse_preserves_exact_ids_and_invalid_input() {
        for lang in ["javascript", "typescript"] {
            let plan = TransformPlan::compile(lang, SCRIPT, false).unwrap();
            assert!(plan.rewrites_member());
            for (input, expected) in [
                (
                    r#"{ "id": 12345678901234567890, "properties":" [ { \"id\": 12345678901234567890, \"name\": \"茶🍵\", \"value\":1.00 } ] ", "keep":"{\"x\":2}" }"#,
                    r#"{"id":12345678901234567890,"properties":[{"id":12345678901234567890,"name":"茶🍵","value":1}],"keep":"{\"x\":2}"}"#,
                ),
                (
                    r#"{"properties":" {\"n\":1,} "}"#,
                    r#"{"properties":" {\"n\":1,} "}"#,
                ),
                (r#"{"properties":"1 2"}"#, r#"{"properties":"1 2"}"#),
                (r#"{"properties":"false"}"#, r#"{"properties":false}"#),
                (r#"{"properties":"null"}"#, r#"{"properties":null}"#),
                (r#"{"propert\u0069es":"\"ok\""}"#, r#"{"properties":"ok"}"#),
                (r#"{"properties":null}"#, r#"{"properties":null}"#),
                (r#"{"properties":""}"#, r#"{"properties":""}"#),
                (r#"{"other":0}"#, r#"{"other":0}"#),
                (
                    r#"{"properties": { "x": 1 } }"#,
                    r#"{"properties":{"x":1}}"#,
                ),
            ] {
                let mut data = vec![];
                assert!(plan.apply(input.as_bytes(), 0, 1, &mut data), "{input}");
                assert_eq!(std::str::from_utf8(&data).unwrap(), expected);
            }
        }
    }

    #[test]
    fn guarded_parse_keeps_object_prefix() {
        let plan = TransformPlan::compile(
            "javascript",
            "try { value.extra=JSON.parse(value.extra); } catch {} return value;",
            true,
        )
        .unwrap();
        let mut data = vec![];
        assert!(plan.apply(br#""a" : {"extra":"[1,2]"}"#, 0, 1, &mut data));
        assert_eq!(data, br#""a" : {"extra":[1,2]}"#);
    }

    #[test]
    fn guarded_parse_falls_back_atomically() {
        for script in [
            SCRIPT.replace("return item", "return\nitem"),
            SCRIPT.replace("return item", "returnitem"),
            SCRIPT.replace(
                "JSON.parse(item.properties)",
                "JSON.parse(item.other.nested)",
            ),
            SCRIPT.replace(
                "catch (error) {",
                "catch (error) { item.properties=error.message;",
            ),
            SCRIPT.replace("properties", "__proto__"),
            SCRIPT.replace("JSON.parse", "JSON.stringify"),
            SCRIPT.replace("error", "return"),
        ] {
            assert!(
                TransformPlan::compile("javascript", &script, false).is_none(),
                "{script}"
            );
        }
        assert!(TransformPlan::compile("python", SCRIPT, false).is_none());
        let plan = TransformPlan::compile("javascript", SCRIPT, false).unwrap();
        for input in [
            r#"{"properties":[1]}"#,
            r#"{"properties":"{\"x\":1,\"x\":2}"}"#,
            r#"{"properties":"1e-9"}"#,
            r#"{"properties":"{\"2\":1}"}"#,
        ] {
            let mut out = b"before".to_vec();
            assert!(!plan.apply(input.as_bytes(), 0, 1, &mut out));
            assert_eq!(out, b"before");
        }
    }
}
