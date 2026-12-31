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

pub(super) fn reserved(name: &str) -> bool {
    "break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public arguments eval await"
      .split_ascii_whitespace().any(|k|k==name)
}

// Per compiled operation, never shared across languages, documents or
// invocations. At most 256 pairs of 1 KiB each. Hash collisions only evict.
#[derive(Default)]
pub(super) struct DecodeCache(std::cell::RefCell<Vec<Slot>>);
#[derive(Default)]
struct Slot {
    raw: Vec<u8>,
    result: Vec<u8>,
}
impl DecodeCache {
    pub fn append(
        &self,
        input: &str,
        out: &mut Vec<u8>,
        decode: impl FnOnce(&mut Vec<u8>) -> Option<bool>,
    ) -> Option<bool> {
        use std::hash::{DefaultHasher, Hasher};
        if input.len() > 1024 || input.is_empty() {
            return decode(out);
        }
        let mut h = DefaultHasher::new();
        h.write(input.as_bytes());
        let mut slots = self.0.borrow_mut();
        if slots.is_empty() {
            slots.resize_with(256, Slot::default)
        }
        let slot = &mut slots[h.finish() as usize & 255];
        if slot.raw == input.as_bytes() {
            out.extend_from_slice(&slot.result);
            return Some(true);
        }
        let start = out.len();
        let ok = decode(out)?;
        if ok && out.len() - start <= 1024 {
            slot.raw.clear();
            slot.raw.reserve_exact(input.len());
            slot.raw.extend_from_slice(input.as_bytes());
            slot.result.clear();
            slot.result.reserve_exact(out.len() - start);
            slot.result.extend_from_slice(&out[start..]);
        }
        Some(ok)
    }
}

pub(super) fn rewrite(
    raw: &str,
    field: &str,
    cache: &DecodeCache,
    out: &mut Vec<u8>,
) -> Option<()> {
    if !raw.starts_with('{') {
        return None;
    }
    let mut cursor = raw;
    write_value(&mut cursor, Some((field, cache)), false, 0, out)?;
    cursor.is_empty().then_some(())
}

// Outer None requests language fallback. Inner None means parsing threw
// and the caller must run the compiled recovery branch.
pub(super) fn decode(raw: &str, lang: &str) -> Option<Option<String>> {
    let mut out = Vec::new();
    if decode_into(raw, lang, &mut out)? {
        Some(Some(String::from_utf8(out).ok()?))
    } else {
        Some(None)
    }
}

// An unguarded parse in a multi-statement try block must replay the row
// so that subsequent writes are skipped exactly as in the language runtime.
pub(super) fn required(raw: &str, lang: &str) -> Option<String> {
    let parsed = decode(raw, lang)?;
    #[cfg(any(target_arch = "wasm32", test))]
    if parsed.is_none() {
        crate::sample::fail("JSON 解析失败，输入字符串不是有效的 JSON");
    }
    parsed
}

// Append directly to the row buffer. False selects the guarded recovery;
// None abandons the entire row, preserving language-specific behavior.
pub(super) fn decode_into(raw: &str, lang: &str, out: &mut Vec<u8>) -> Option<bool> {
    let text: Cow<'_, str> = if raw.contains('\\') {
        Cow::Owned(serde_json::from_str(raw).ok()?)
    } else {
        Cow::Borrowed(raw.strip_prefix('"')?.strip_suffix('"')?)
    };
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
            return Some(false);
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
        return Some(false);
    };
    let mut decoded = value.get();
    write_value(&mut decoded, None, true, 1, out)?;
    if !decoded.is_empty() {
        return None;
    }
    Some(true)
}

pub(super) fn quoted_len(raw: &str) -> Option<(usize, bool)> {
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
    Some((i + 1, escapes))
}

fn string<'a>(cursor: &mut &'a str) -> Option<Cow<'a, str>> {
    let raw = *cursor;
    let (size, escapes) = quoted_len(raw)?;
    *cursor = &raw[size..];
    if escapes {
        Some(Cow::Owned(serde_json::from_str(&raw[..size]).ok()?))
    } else {
        Some(Cow::Borrowed(&raw[1..size - 1]))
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
    field: Option<(&str, &DecodeCache)>,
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
        // The outer stream and the embedded RawValue are already validated.
        // Most numeric tokens are unsigned integers; avoid rescanning them
        // for exponent notation or decimal normalization.
        let bytes = raw.as_bytes();
        let mut n = 0;
        let mut normalize = first == b'-';
        while let Some(&b) = bytes.get(n) {
            if b.is_ascii_whitespace() || matches!(b, b',' | b']' | b'}') {
                break;
            }
            normalize |= matches!(b, b'.' | b'e' | b'E');
            n += 1;
        }
        if n == 0 {
            return None;
        }
        let token = &raw[..n];
        *cursor = &raw[n..];
        let token = if normalize && (first == b'-' || first.is_ascii_digit()) {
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
    // Most embedded objects have a handful of short, unescaped keys.
    // Borrow those keys inline. Promote once for escaped or wider objects.
    let mut small = [""; 8];
    #[cfg(any(target_arch = "wasm32", test))]
    let mut found = false;
    let mut count = 0;
    let mut seen: Option<HashSet<Cow<'_, str>>> = None;
    while *cursor.as_bytes().first()? != close {
        let mut selected = false;
        if object {
            let key = string(cursor)?;
            // JavaScript reorders integer-index keys. Dynamic parsing also
            // handles duplicate keys (last wins) in the embedded string.
            if key == "__proto__"
                || key == "isLosslessNumber"
                || (matches!(key.as_bytes().first(), Some(b'0'..=b'9' | b'+'))
                    && key.parse::<u32>().is_ok())
            {
                return None;
            }
            selected = field.is_some_and(|(name, _)| name == key.as_ref());
            quote(out, &key)?;
            if inner {
                match key {
                    Cow::Borrowed(name) if count < small.len() && seen.is_none() => {
                        if small[..count].contains(&name) {
                            return None;
                        }
                        small[count] = name;
                        count += 1;
                    }
                    _ => {
                        let keys = seen.get_or_insert_with(|| {
                            small[..count].iter().copied().map(Cow::Borrowed).collect()
                        });
                        if keys.len() >= 65536 || !keys.insert(key) {
                            return None;
                        }
                    }
                }
            }
            out.push(b':');
            *cursor = cursor.trim_start().strip_prefix(':')?.trim_start();
        }
        if selected && cursor.starts_with('"') {
            let (size, escapes) = quoted_len(cursor)?;
            let (token, rest) = cursor.split_at(size);
            *cursor = rest;
            let _parsed = field?.1.append(token, out, |out| {
                let text = if escapes {
                    Cow::Owned(serde_json::from_str::<String>(token).ok()?)
                } else {
                    Cow::Borrowed(&token[1..size - 1])
                };
                if let Ok(value) = serde_json::from_str::<&RawValue>(&text) {
                    let mut decoded = value.get();
                    write_value(&mut decoded, None, true, depth + 1, out)?;
                    return decoded.is_empty().then_some(true);
                }
                quote(out, &text)?;
                Some(false)
            })?;
            #[cfg(any(target_arch = "wasm32", test))]
            if !_parsed {
                crate::sample::handled();
            }
        } else {
            // Arrays have a special ToString conversion in JS. Let the
            // sandbox handle it except for [], which converts to "".
            if selected && cursor.starts_with('[') && !cursor[1..].trim_start().starts_with(']') {
                #[cfg(any(target_arch = "wasm32", test))]
                crate::sample::fail("JSON 解析需要原语言处理数组或对象的类型转换");
                return None;
            }
            #[cfg(any(target_arch = "wasm32", test))]
            if selected && cursor.starts_with(['{', '[']) {
                crate::sample::handled();
            }
            write_value(cursor, None, inner, depth + 1, out)?;
        }
        #[cfg(any(target_arch = "wasm32", test))]
        {
            found |= selected;
        }
        *cursor = cursor.trim_start();
        if *cursor.as_bytes().first()? == close {
            break;
        }
        *cursor = cursor.strip_prefix(',')?.trim_start();
        out.push(b',');
    }
    #[cfg(any(target_arch = "wasm32", test))]
    if field.is_some() && !found {
        crate::sample::handled();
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
    fn cache_requires_exact_success_and_preserves_output_prefix() {
        let cache = super::DecodeCache::default();
        let mut out = vec![1];
        for i in 0..1024 {
            let key = format!("payload{i}");
            let bytes = i.to_string();
            assert_eq!(
                cache.append(&key, &mut out, |o| {
                    o.extend_from_slice(bytes.as_bytes());
                    Some(true)
                }),
                Some(true)
            );
            assert_eq!(cache.append(&key, &mut out, |_| panic!()), Some(true));
            assert_eq!(&out[1..], bytes.repeat(2).as_bytes());
            out.truncate(1);
        }
        assert_eq!(cache.0.borrow().len(), 256);
        for _ in 0..2 {
            assert_eq!(cache.append("bad", &mut out, |_| Some(false)), Some(false));
            assert_eq!(cache.append("fallback", &mut out, |_| None), None);
        }
    }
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
    fn guarded_nested_parse_preserves_atomic_fallback() {
        let script = SCRIPT.replace(
            "JSON.parse(item.properties)",
            "JSON.parse(item.other.nested)",
        );
        let plan = TransformPlan::compile("javascript", &script, false).unwrap();
        let mut out = vec![];
        assert!(plan.apply(br#"{"other":{"nested":"42"}}"#, 0, 1, &mut out));
        assert_eq!(out, br#"{"other":{"nested":"42"},"properties":42}"#);
        // A definite syntax error leaves the target untouched under empty catch.
        out.clear();
        assert!(plan.apply(br#"{"other":{"nested":"3."}}"#, 0, 1, &mut out));
        assert_eq!(out, br#"{"other":{"nested":"3."}}"#);
        // Arrays can coerce to valid JSON. Preserve atomic fallback for these.
        assert!(!plan.apply(br#"{"other":{"nested":[42]}}"#, 0, 1, &mut out));
        assert_eq!(out, br#"{"other":{"nested":"3."}}"#);
    }
    #[test]
    fn guarded_parse_falls_back_atomically() {
        for script in [
            SCRIPT.replace("return item", "return\nitem"),
            SCRIPT.replace("return item", "returnitem"),
            SCRIPT.replace(
                "catch (error) {",
                "catch (error) { item.properties=error.message;",
            ),
            SCRIPT.replace("properties", "__proto__"),
            SCRIPT.replace(
                "JSON.parse(item.properties)",
                "JSON.stringify(item.properties, replacer)",
            ),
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

#[cfg(test)]
mod allocation_tests {
    use crate::TransformPlan;
    #[test]
    fn guarded_write_preserves_unselected_tokens_and_rolls_back_partial_results() {
        let plan = TransformPlan::compile(
            "javascript",
            "try { item.x=JSON.parse(item.x) } catch { item.x=null } return item",
            false,
        )
        .unwrap();
        for (input, expected) in [
            (
                r#"{ "note":"a\\\"b,茶", "q":[ 1, 2 ], "x":"{ \"key\": 1.00 }", "id":9007199254740993 }"#,
                r#"{"note":"a\\\"b,茶","q":[ 1, 2 ],"x":{"key":1},"id":9007199254740993}"#,
            ),
            (
                r#"{"a":1,"x":"!","b":[ 0, false ]}"#,
                r#"{"a":1,"x":null,"b":[ 0, false ]}"#,
            ),
            (r#"{"a":1}"#, r#"{"a":1,"x":null}"#),
        ] {
            serde_json::from_str::<serde_json::Value>(input).unwrap();
            let mut output = b"prefix:".to_vec();
            assert!(plan.apply(input.as_bytes(), 0, 1, &mut output));
            assert_eq!(output, format!("prefix:{expected}").as_bytes());
        }
    }

    #[test]
    fn both_inline_and_promoted_embedded_keys_reject_duplicates() {
        for body in ["", "item.x=null"] {
            let script =
                format!("try {{item.x=JSON.parse(item.x)}} catch {{ {body} }} return item");
            let plan = TransformPlan::compile("javascript", &script, false).unwrap();
            for nested in [
                r#"{"a":1,"\u0061":2}"#,
                r#"{"a":1,"b":2,"c":3,"d":4,"e":5,"f":6,"g":7,"h":8,"a":9}"#,
                r#"{"a":1,"b":2,"c":3,"d":4,"e":5,"f":6,"g":7,"h":8,"i":9,"i":10}"#,
            ] {
                let input = serde_json::json!({"x":nested}).to_string();
                let mut output = b"prefix".to_vec();
                assert!(!plan.apply(input.as_bytes(), 0, 1, &mut output));
                assert_eq!(output, b"prefix");
            }
        }
    }
}
