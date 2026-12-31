//! Recognized JSON encoders only. Validate embedded JSON independently of
//! the outer document. Defer ambiguous values to the originating runtime.
use super::parse_field::quoted_len;
use crate::stream::MAX_BYTES;
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::fmt::Write;

#[derive(Clone, Copy, PartialEq)]
enum Dialect {
    Js,
    Python,
    Ruby,
    Php,
    Lua,
}

impl Dialect {
    fn new(lang: &str) -> Option<Self> {
        Some(match lang {
            "javascript" | "typescript" => Self::Js,
            "python" => Self::Python,
            "ruby" => Self::Ruby,
            "php" => Self::Php,
            "lua" => Self::Lua,
            _ => return None,
        })
    }
}

// A matching prefix is just a byte count. Materialize only on first
// divergence. In particular spaces inside string tokens are never trimmed.
struct Encoder<'a> {
    source: &'a str,
    dialect: Dialect,
    indent: usize,
    nodes: usize,
    matched: usize,
    changed: Option<String>,
}

impl<'a> Encoder<'a> {
    fn position(&self) -> usize {
        self.changed.as_ref().map_or(self.matched, String::len)
    }
    fn emit(&mut self, s: &str) -> Option<()> {
        let end = self.position().checked_add(s.len())?;
        if end > MAX_BYTES {
            return None;
        }
        if self.changed.is_none()
            && self.source.as_bytes()[self.matched..].starts_with(s.as_bytes())
        {
            self.matched = end;
        } else {
            self.changed
                .get_or_insert_with(|| self.source[..self.matched].to_owned())
                .push_str(s);
        }
        Some(())
    }
    fn newline(&mut self, depth: usize) -> Option<()> {
        if self.indent > 0 {
            self.emit("\n")?;
            self.emit(&" ".repeat(depth * self.indent))?;
        }
        Some(())
    }
    fn string(&mut self, token: &str, escapes: bool) -> Option<()> {
        let canonical;
        let quoted = if escapes {
            let decoded: String = serde_json::from_str(token).ok()?;
            canonical = serde_json::to_string(&decoded).ok()?;
            &canonical
        } else {
            token
        };
        match self.dialect {
            Dialect::Python if quoted.bytes().any(|b| b >= 127) => {
                // json.dumps uses ensure_ascii=True and UTF-16 surrogate pairs.
                let mut ascii = String::new();
                for unit in quoted.encode_utf16() {
                    if unit < 127 {
                        ascii.push(unit as u8 as char)
                    } else {
                        write!(ascii, "\\u{unit:04x}").ok()?;
                    }
                    if ascii.len() > MAX_BYTES {
                        return None;
                    }
                }
                self.emit(&ascii)
            }
            Dialect::Php if quoted.contains(['\u{2028}', '\u{2029}']) => self.emit(
                &quoted
                    .replace('\u{2028}', r"\u2028")
                    .replace('\u{2029}', r"\u2029"),
            ),
            _ => self.emit(quoted),
        }
    }
    fn atom(&mut self, token: &str) -> Option<()> {
        if matches!(token, "true" | "false" | "null") {
            return self.emit(token);
        }
        if token.len() > 4096 {
            return None;
        }
        // json_encode_exact preserves even non-native numeric spellings.
        if self.dialect == Dialect::Php {
            return self.emit(token);
        }
        if token.contains(['e', 'E']) {
            return None;
        }
        let mut n = token;
        if token.contains('.') {
            // The precision JS runtime round-trips small ordinary decimals,
            // retaining original spellings for higher precision. Python and
            // Ruby have their own fractional/exponent formatting rules.
            if self.dialect != Dialect::Js
                || token.len() > 15
                || token.trim_start_matches('-').starts_with("0.000000")
            {
                return None;
            }
            n = n.trim_end_matches('0').trim_end_matches('.');
        }
        self.emit(if n == "-0" { "0" } else { n })
    }
    fn value(&mut self, cursor: &mut &'a str, depth: usize) -> Option<()> {
        self.nodes += 1;
        if depth > 96 || (self.dialect == Dialect::Lua && self.nodes > 65536) {
            return None;
        }
        let s = cursor.trim_start();
        match s.as_bytes().first()? {
            b'"' => {
                let (len, escapes) = quoted_len(s)?;
                *cursor = &s[len..];
                self.string(&s[..len], escapes)
            }
            b'[' | b'{' => {
                let object = s.starts_with('{');
                let close = if object { "}" } else { "]" };
                self.emit(&s[..1])?;
                *cursor = s[1..].trim_start();
                let start = self.position();
                let mut keys = Vec::new();
                let mut count = 0;
                while !cursor.starts_with(close) {
                    if count > 0 {
                        *cursor = cursor.strip_prefix(',')?.trim_start();
                        self.emit(if self.dialect == Dialect::Python {
                            ", "
                        } else {
                            ","
                        })?;
                    }
                    self.newline(depth + 1)?;
                    if object {
                        let (len, escapes) = quoted_len(cursor)?;
                        // Never confuse escaped keys, duplicate keys or JS
                        // integer-index enumeration with insertion order.
                        if escapes || count >= 128 {
                            return None;
                        }
                        let key = &cursor[1..len - 1];
                        if matches!(self.dialect, Dialect::Js | Dialect::Lua)
                            && (matches!(key, "__proto__" | "isLosslessNumber")
                                || key.parse::<u32>().is_ok())
                        {
                            return None;
                        }
                        if keys.iter().any(|&(name, _, _)| name == key) {
                            return None;
                        }
                        keys.push((key, self.position(), 0));
                        self.string(&cursor[..len], false)?;
                        *cursor = cursor[len..].trim_start().strip_prefix(':')?;
                        self.emit(if self.indent > 0 || self.dialect == Dialect::Python {
                            ": "
                        } else {
                            ":"
                        })?;
                    }
                    self.value(cursor, depth + 1)?;
                    if object {
                        keys.last_mut()?.2 = self.position();
                    }
                    count += 1;
                    *cursor = cursor.trim_start();
                }
                if self.dialect == Dialect::Lua && !keys.windows(2).all(|w| w[0].0 < w[1].0) {
                    // Lua stringifyJson sorts object fields by UTF-8 bytes.
                    // Reorder this object's spans only, leaving arrays intact.
                    keys.sort_unstable_by_key(|k| k.0);
                    let body = match &mut self.changed {
                        Some(text) => Cow::Owned(text.split_off(start)),
                        None => {
                            let end = self.matched;
                            self.matched = start;
                            Cow::Borrowed(&self.source[start..end])
                        }
                    };
                    for (i, (_, a, b)) in keys.into_iter().enumerate() {
                        if i > 0 {
                            self.emit(",")?;
                        }
                        self.emit(&body[a - start..b - start])?;
                    }
                }
                if count > 0 {
                    self.newline(depth)?;
                }
                *cursor = cursor.strip_prefix(close)?;
                self.emit(close)
            }
            _ => {
                let n = s
                    .bytes()
                    .take_while(|b| !b.is_ascii_whitespace() && !matches!(b, b',' | b']' | b'}'))
                    .count();
                if n == 0 {
                    return None;
                }
                *cursor = &s[n..];
                self.atom(&s[..n])
            }
        }
    }
}

fn render(source: &str, dialect: Dialect, indent: usize) -> Option<Cow<'_, str>> {
    if indent > 0 && dialect != Dialect::Js {
        return None;
    }
    let mut enc = Encoder {
        source,
        dialect,
        indent: indent.min(10),
        nodes: 0,
        matched: 0,
        changed: None,
    };
    let mut cursor = source;
    enc.value(&mut cursor, 0)?;
    if !cursor.trim().is_empty() {
        return None;
    }
    Some(match enc.changed {
        Some(text) => Cow::Owned(text),
        None => Cow::Borrowed(&source[..enc.matched]),
    })
}

// JSON.parse(JSON.stringify(x)) emits the normalized JSON token directly.
pub(super) fn roundtrip(raw: &str, lang: &str, out: &mut Vec<u8>) -> Option<()> {
    if Dialect::new(lang)? != Dialect::Js {
        return None;
    }
    out.extend_from_slice(render(raw, Dialect::Js, 0)?.as_bytes());
    Some(())
}

// Some(false) selects the script's catch branch. None asks for the original
// runtime, including dialect extensions and Unicode surrogate edge cases.
pub(super) fn encode(
    raw: &str,
    lang: &str,
    parse: bool,
    indent: usize,
    out: &mut Vec<u8>,
) -> Option<bool> {
    let dialect = Dialect::new(lang)?;
    let text;
    let source = if parse && raw.starts_with('"') {
        text = serde_json::from_str::<String>(raw).ok()?;
        if dialect == Dialect::Php && text.contains(r"\u0000") {
            return None;
        }
        if serde_json::from_str::<&RawValue>(&text).is_err() {
            if text.contains(r"\u")
                || text.contains('\u{feff}')
                || (dialect == Dialect::Python
                    && (text.contains("NaN") || text.contains("Infinity")))
                || (dialect == Dialect::Ruby && text.contains(['/', '\\']))
                || (dialect == Dialect::Lua
                    && text
                        .bytes()
                        .filter(|b| matches!(b, b'[' | b'{' | b','))
                        .take(129)
                        .count()
                        > 128)
            {
                return None;
            }
            return Some(false);
        }
        text.as_str()
    } else if !parse || (dialect == Dialect::Js && !raw.starts_with(['[', '{'])) {
        // Outer tokens have already passed Stream's structural validation.
        raw
    } else {
        return None;
    };
    let normalized = render(source, dialect, indent)?;
    if parse
        && raw.starts_with('"')
        && matches!(&normalized, Cow::Borrowed(s) if s.len() == source.len())
        && !raw.contains(r"\u")
        && !raw.contains(r"\/")
    {
        // Both levels are JSON strings here. Reuse the original encoded token.
        out.extend_from_slice(raw.as_bytes());
    } else {
        // An indented payload can fit the field budget but expand beyond
        // it when quoted a second time. Bound that final allocation too.
        if normalized.len() > (MAX_BYTES - 2) / 2 {
            let extra = normalized
                .bytes()
                .filter(|&b| matches!(b, b'"' | b'\\' | b'\n'))
                .count();
            if normalized.len() + extra + 2 > MAX_BYTES {
                return None;
            }
        }
        serde_json::to_writer(out, normalized.as_ref()).ok()?;
    }
    Some(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encoded(lang: &str, inner: &str, indent: usize) -> String {
        let input = serde_json::to_string(inner).unwrap();
        let mut output = vec![];
        assert_eq!(
            encode(&input, lang, true, indent, &mut output),
            Some(true),
            "{lang} {inner}"
        );
        serde_json::from_slice(&output).unwrap()
    }

    #[test]
    fn canonical_text_is_borrowed_and_noncanonical_tokens_are_normalized() {
        let text = r#"{"a":"hello world","b":[1,2,null,false]}"#;
        assert!(matches!(render(text,Dialect::Js,0),Some(Cow::Borrowed(x)) if x==text));
        for lang in ["javascript", "typescript"] {
            assert_eq!(encoded(lang, r#"{"a": "a"}"#, 0), r#"{"a":"a"}"#);
            assert_eq!(
                encoded(
                    lang,
                    r#" { "s": "a b", "code":"\u0061", "n": [ -0, 1.00, 9007199254740993 ] } "#,
                    0
                ),
                r#"{"s":"a b","code":"a","n":[0,1,9007199254740993]}"#
            );
            assert_eq!(
                encoded(lang, r#"{"a":[1,{}]}"#, 2),
                "{\n  \"a\": [\n    1,\n    {}\n  ]\n}"
            );
            let mut out = vec![];
            roundtrip(r#"{ "b": -0, "a":1.0 }"#, lang, &mut out).unwrap();
            assert_eq!(out, br#"{"b":0,"a":1}"#);
        }
    }
    #[test]
    fn dialects_keep_their_own_spacing_escaping_and_key_order() {
        let input = r#"{"z":[{"b":"茶🍵","a":"\\"}],"a":2}"#;
        assert_eq!(
            encoded("python", input, 0),
            r#"{"z": [{"b": "\u8336\ud83c\udf75", "a": "\\"}], "a": 2}"#
        );
        assert_eq!(
            encoded("lua", input, 0),
            r#"{"a":2,"z":[{"a":"\\","b":"茶🍵"}]}"#
        );
        assert_eq!(
            encoded("lua", r#"{"z":{"b":1,"a":2},"a":[{"b":2,"a":4}]}"#, 0),
            r#"{"a":[{"a":4,"b":2}],"z":{"a":2,"b":1}}"#
        );
        for lang in ["php", "ruby", "typescript", "javascript"] {
            assert_eq!(encoded(lang, input, 0), input);
        }
        assert_eq!(
            encoded("php", r#"[-0,1.00,1e5,"\u2028"]"#, 0),
            r#"[-0,1.00,1e5,"\u2028"]"#
        );
    }
    #[test]
    fn outer_string_escapes_are_normalized_as_well() {
        let mut out = vec![];
        assert_eq!(
            encode(r#""{\u0022a\u0022:1}""#, "javascript", true, 0, &mut out),
            Some(true)
        );
        assert_eq!(out, br#""{\"a\":1}""#);
    }
    #[test]
    fn fallback_is_distinct_from_a_caught_error() {
        for lang in ["javascript", "typescript", "python", "lua", "php", "ruby"] {
            let mut out = vec![0];
            assert_eq!(encode(r#""!bad""#, lang, true, 0, &mut out), Some(false));
            assert_eq!(
                encode(r#""{\"x\":1,\"x\":2}""#, lang, true, 0, &mut out),
                None
            );
            assert_eq!(out, [0]);
            assert_eq!(encode(r#"{"n":1}"#, lang, false, 0, &mut out), Some(true));
            let decoded: String = serde_json::from_slice(&out[1..]).unwrap();
            assert_eq!(
                decoded,
                if lang == "python" {
                    r#"{"n": 1}"#
                } else {
                    r#"{"n":1}"#
                }
            );
        }
        for raw in [
            r#"{"2":1,"1":2}"#,
            r#"{"isLosslessNumber":true}"#,
            r#"{"__proto__":0}"#,
            r#"{"n":1e-100}"#,
        ] {
            assert_eq!(encode(raw, "javascript", false, 0, &mut vec![]), None);
        }
    }
}
