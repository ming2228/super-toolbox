// Terminal, independent edits only. No mutation of a JS object is simulated:
// omit a key at serialization time, preserving null as an ordinary JSON token.
use super::{member, parse_field, split};
use crate::expr;
use serde_json::value::RawValue;
use std::borrow::Cow;

pub(super) struct Edit {
    target: String,
    op: Op,
}

enum Op {
    Omit,
    RequireExisting,
    Null,
    Copy(String, Missing, bool),
    Literal(&'static str),
    Parse {
        source: String,
        lang: String,
        failure: Vec<Edit>,
        cache: parse_field::DecodeCache,
    },
}

enum Missing {
    Omit,
    Null,
    Raise,
}

impl Edit {
    pub fn parse(
        lang: &str,
        target: String,
        source: String,
        body: &str,
        object: bool,
    ) -> Option<Self> {
        safe(&source)?;
        safe(&target)?;
        let failure = if body.trim().is_empty() {
            Vec::new()
        } else {
            let root = if object { "value" } else { "item" };
            let script = if lang == "php" {
                format!("{body}\nreturn ${root};")
            } else {
                format!("{body}\nreturn {root}")
            };
            compile(lang, &script, object)?
        };
        Some(Self {
            target,
            op: Op::Parse {
                source,
                lang: lang.into(),
                failure,
                cache: Default::default(),
            },
        })
    }
}

pub(super) fn field<'a>(lang: &str, root: &str, t: &[&'a str]) -> Option<&'a str> {
    let name = match (lang, t) {
        ("javascript" | "typescript" | "lua", [r, ".", name]) if *r == root => {
            if lang == "lua" && super::property(lang, name).is_none() {
                return None;
            }
            *name
        }
        ("php", [r, "->", name]) if *r == root => *name,
        ("javascript" | "typescript" | "python" | "lua" | "ruby", [r, "[", name, "]"])
            if *r == root =>
        {
            quoted(name)?
        }
        _ => return None,
    };
    safe(name)
}
fn quoted(s: &str) -> Option<&str> {
    if !s.starts_with(['\'', '"']) {
        return None;
    }
    s.get(1..s.len() - 1)
}
pub(super) fn safe(name: &str) -> Option<&str> {
    if !name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || matches!(
            name,
            "__proto__"
                | "constructor"
                | "toString"
                | "valueOf"
                | "hasOwnProperty"
                | "toLocaleString"
                | "isPrototypeOf"
                | "propertyIsEnumerable"
                | "__defineGetter__"
                | "__defineSetter__"
                | "__lookupGetter__"
                | "__lookupSetter__"
        )
    {
        return None;
    }
    Some(name)
}

pub(super) fn compile(lang: &str, code: &str, object: bool) -> Option<Vec<Edit>> {
    if code.len() > 4096 || code.contains(['\u{2028}', '\u{2029}']) {
        return None;
    }
    let root = match (lang, object) {
        ("php", true) => "$value",
        ("php", false) => "$item",
        (_, true) => "value",
        _ => "item",
    };
    let js = matches!(lang, "javascript" | "typescript");
    let code = code.trim();
    let body = if lang == "php" {
        code.strip_suffix(';')?
    } else {
        code
    };
    let mut statements = Vec::new();
    let mut lines = body.lines().peekable();
    while let Some(line) = lines.next() {
        if lang == "python" && line.starts_with([' ', '\t']) {
            return None;
        }
        for stmt in split(line, ";")? {
            if !stmt.is_empty() {
                statements.push(expr::lex(stmt).ok()?);
            }
        }
        if lang == "php" && !line.trim_end().ends_with(';') && lines.peek().is_some() {
            return None;
        }
    }
    if statements.pop()?.as_slice() != ["return", root]
        || statements.is_empty()
        || statements.len() > 16
    {
        return None;
    }
    let mut edits: Vec<Edit> = Vec::new();
    for tokens in &statements {
        let (target, op) = match tokens.as_slice() {
            ["delete", path @ ..] if js => (field(lang, root, path)?, Op::Omit),
            ["del", path @ ..] if lang == "python" => {
                (field(lang, root, path)?, Op::RequireExisting)
            }
            [r, ".", "pop", "(", key, ")"] if lang == "python" && *r == root => {
                (safe(quoted(key)?)?, Op::RequireExisting)
            }
            ["unset", "(", r, "->", key, ")"] if lang == "php" && *r == root => {
                (safe(key)?, Op::Omit)
            }
            [r, ".", "pop", "(", key, ",", "None", ")"] if lang == "python" && *r == root => {
                (safe(quoted(key)?)?, Op::Omit)
            }
            [r, ".", "delete", "(", key, ")"] if lang == "ruby" && *r == root => {
                (safe(quoted(key)?)?, Op::Omit)
            }
            _ => {
                let eq = tokens.iter().position(|&s| s == "=")?;
                let target = field(lang, root, &tokens[..eq])?;
                let rhs = &tokens[eq + 1..];
                let op = match (lang, rhs) {
                    ("javascript" | "typescript", ["undefined"]) | ("lua", ["nil"]) => Op::Omit,
                    ("javascript" | "typescript" | "lua" | "php", ["null"])
                    | ("python", ["None"])
                    | ("ruby", ["nil"]) => Op::Null,
                    (_, ["0"]) => Op::Literal("0"),
                    (_, ["\"\"" | "''"]) => Op::Literal("\"\""),
                    ("python", ["False"])
                    | ("javascript" | "typescript" | "lua" | "php" | "ruby", ["false"]) => {
                        Op::Literal("false")
                    }
                    ("python", ["True"])
                    | ("javascript" | "typescript" | "lua" | "php" | "ruby", ["true"]) => {
                        Op::Literal("true")
                    }
                    ("javascript" | "typescript" | "ruby" | "python" | "lua", ["{", "}"]) => {
                        Op::Literal("{}")
                    }
                    ("javascript" | "typescript" | "ruby" | "python" | "php", ["[", "]"]) => {
                        Op::Literal("[]")
                    }
                    ("lua", ["array", "(", ")"]) => Op::Literal("[]"),
                    ("python", [r, ".", "get", "(", key, ")"]) if *r == root => {
                        Op::Copy(safe(quoted(key)?)?.into(), Missing::Null, false)
                    }
                    _ => {
                        let (path, missing, falsy) = match rhs {
                            [path @ .., "?", "?", "null"]
                                if js
                                    && rhs[rhs.len() - 3].as_ptr().wrapping_add(1)
                                        == rhs[rhs.len() - 2].as_ptr() =>
                            {
                                (path, Missing::Null, false)
                            }
                            [path @ .., "||", "null"] if js => (path, Missing::Null, true),
                            _ if js || lang == "lua" => (rhs, Missing::Omit, false),
                            _ if lang == "python" => (rhs, Missing::Raise, false),
                            _ => (rhs, Missing::Null, false),
                        };
                        Op::Copy(field(lang, root, path)?.into(), missing, falsy)
                    }
                };
                (target, op)
            }
        };
        // Repeated writes, dependencies and observable intermediate state
        // require language semantics (including insertion order).
        if edits
            .iter()
            .any(|e| e.target == target || matches!(&op,Op::Copy(src,_,_) if src==&e.target))
        {
            return None;
        }
        edits.push(Edit {
            target: target.into(),
            op,
        });
    }
    Some(edits)
}

enum Effect<'a> {
    Omit,
    Write(Cow<'a, str>),
}

pub(super) fn fields<'a>(
    raw: &'a str,
    mut visit: impl FnMut(&str, &str, &'a str) -> Option<()>,
) -> Option<()> {
    let mut text = raw.strip_prefix('{')?.strip_suffix('}')?.trim();
    while !text.is_empty() {
        let (quoted, rest) = member(text)?;
        let name: Cow<'_, str> = if quoted.contains('\\') {
            Cow::Owned(serde_json::from_str(quoted).ok()?)
        } else {
            Cow::Borrowed(&quoted[1..quoted.len() - 1])
        };
        // The outer row is already validated. Skip scalar values without
        // constructing a deserializer for every field of every member.
        let size = match rest.as_bytes().first()? {
            b'"' => parse_field::quoted_len(rest)?.0,
            b'[' | b'{' => {
                let mut reader = serde_json::Deserializer::from_str(rest).into_iter::<&RawValue>();
                reader.next()?.ok()?.get().len()
            }
            _ => rest
                .bytes()
                .take_while(|b| !b.is_ascii_whitespace() && *b != b',')
                .count(),
        };
        let (value, remaining) = rest.split_at(size);
        visit(&name, quoted, value)?;
        text = remaining.trim_start();
        if !text.is_empty() {
            text = text.strip_prefix(',')?.trim_start();
        }
    }
    Some(())
}

// A guarded in-place decode needs no source lookup or materialized effects.
// Stream has already rejected duplicate keys. Keep all unselected values as
// raw tokens, including whitespace within nested arrays and precision tokens.
fn rewrite_same_field(
    raw: &str,
    field: &str,
    lang: &str,
    failure: &[Edit],
    cache: &parse_field::DecodeCache,
    out: &mut Vec<u8>,
) -> Option<()> {
    let start = out.len();
    let mut success = false;
    out.push(b'{');
    fields(raw, |name, key, value| {
        if out.len() > start + 1 {
            out.push(b',');
        }
        out.extend_from_slice(key.as_bytes());
        out.push(b':');
        if name != field {
            out.extend_from_slice(value.as_bytes());
        } else if value.starts_with('"') {
            success = cache.append(value, out, |buf| parse_field::decode_into(value, lang, buf))?;
        } else if matches!(lang, "javascript" | "typescript") {
            if value.starts_with(['[', '{']) {
                #[cfg(any(target_arch = "wasm32", test))]
                crate::sample::fail("JSON 解析需要原语言处理数组或对象的类型转换");
                return None;
            }
            out.extend_from_slice(value.as_bytes());
            success = true;
        } else if lang == "php" && value != "null" {
            return None;
        }
        Some(())
    })?;
    if success {
        out.push(b'}');
    } else {
        out.truncate(start);
        #[cfg(any(target_arch = "wasm32", test))]
        crate::sample::handled();
        if failure.is_empty() {
            out.extend_from_slice(raw.as_bytes());
        } else {
            return rewrite(raw, failure, out);
        }
    }
    Some(())
}

pub(super) fn rewrite(raw: &str, edits: &[Edit], out: &mut Vec<u8>) -> Option<()> {
    if let [Edit {
        target,
        op:
            Op::Parse {
                source,
                lang,
                failure,
                cache,
            },
    }] = edits
    {
        if source == target {
            return rewrite_same_field(raw, target, lang, failure, cache, out);
        }
    }
    let mut sources = [None; 16];
    if edits
        .iter()
        .any(|e| matches!(e.op, Op::Copy(..) | Op::Parse { .. }))
    {
        fields(raw, |name, _, value| {
            for (i, e) in edits.iter().enumerate() {
                if matches!(&e.op,Op::Copy(src,..)|Op::Parse{source:src,..} if src==name) {
                    sources[i] = Some(value);
                }
            }
            Some(())
        })?;
    }
    let mut effects = Vec::with_capacity(edits.len());
    for (edit, source) in edits.iter().zip(sources) {
        effects.push(match &edit.op {
            Op::Omit | Op::RequireExisting => Effect::Omit,
            Op::Null => Effect::Write(Cow::Borrowed("null")),
            Op::Copy(_, missing, falsy) => match source {
                None => match missing {
                    Missing::Omit => Effect::Omit,
                    Missing::Null => Effect::Write(Cow::Borrowed("null")),
                    Missing::Raise => {
                        #[cfg(any(target_arch = "wasm32", test))]
                        crate::sample::fail("读取的字段不存在");
                        return None;
                    }
                },
                Some(v)
                    if *falsy
                        && (matches!(v, "false" | "\"\"")
                            || v.split(['e', 'E'])
                                .next()?
                                .bytes()
                                .all(|b| matches!(b, b'-' | b'.' | b'0'))) =>
                {
                    Effect::Write(Cow::Borrowed("null"))
                }
                Some(v) => Effect::Write(Cow::Borrowed(v)),
            },
            Op::Literal(text) => Effect::Write(Cow::Borrowed(text)),
            Op::Parse { lang, failure, .. } => {
                let parsed = match source {
                    Some(v) if v.starts_with('"') => parse_field::decode(v, lang)?.map(Cow::Owned),
                    Some(v) if matches!(lang.as_str(), "javascript" | "typescript") => {
                        if v.starts_with(['[', '{']) {
                            #[cfg(any(target_arch = "wasm32", test))]
                            crate::sample::fail("JSON 解析需要原语言处理数组或对象的类型转换");
                            return None;
                        }
                        Some(Cow::Borrowed(v))
                    }
                    Some(v) if lang == "php" && v != "null" => return None,
                    _ => None,
                };
                #[cfg(any(target_arch = "wasm32", test))]
                if parsed.is_none() {
                    crate::sample::handled();
                }
                if let Some(value) = parsed {
                    Effect::Write(value)
                } else if failure.is_empty() {
                    out.extend_from_slice(raw.as_bytes());
                    return Some(());
                } else {
                    return rewrite(raw, failure, out);
                }
            }
        });
    }
    let mut seen = 0u16;
    let start = out.len();
    out.push(b'{');
    let mut emit = |key: &str, value: &str| {
        if out.len() - start + key.len() + value.len() + 2 > super::MAX_BYTES {
            return None;
        }
        if out.len() > start + 1 {
            out.push(b',');
        }
        out.extend_from_slice(key.as_bytes());
        out.push(b':');
        out.extend_from_slice(value.as_bytes());
        Some(())
    };
    fields(raw, |name, key, value| {
        if let Some(i) = edits.iter().position(|e| e.target == name) {
            seen |= 1 << i;
            match &effects[i] {
                Effect::Omit => return Some(()),
                Effect::Write(text) => return emit(key, text),
            }
        }
        emit(key, value)
    })?;
    for (i, e) in edits.iter().enumerate() {
        if seen & (1 << i) == 0 {
            if matches!(e.op, Op::RequireExisting) {
                return None;
            }
            if let Effect::Write(text) = &effects[i] {
                emit(&serde_json::to_string(&e.target).ok()?, text)?;
            }
        }
    }
    out.push(b'}');
    Some(())
}

#[cfg(test)]
mod tests {
    use crate::TransformPlan;

    #[test]
    fn terminal_omissions_do_not_erase_nulls() {
        let p = TransformPlan::compile(
            "javascript",
            "item.x=undefined; item.y=item.src ?? null; item.z=item.src || null; return item",
            false,
        )
        .unwrap();
        for (input, want) in [
            (r#"{"x":1,"src":0}"#, r#"{"src":0,"y":0,"z":null}"#),
            (r#"{"x":null,"z":2}"#, r#"{"z":null,"y":null}"#),
            (
                r#"{"src":null,"x":{},"other":null}"#,
                r#"{"src":null,"other":null,"y":null,"z":null}"#,
            ),
        ] {
            let mut out = Vec::new();
            assert!(p.apply(input.as_bytes(), 0, 1, &mut out));
            assert_eq!(out, want.as_bytes());
        }
    }

    #[test]
    fn guarded_missing_source_keeps_destination_but_null_replaces_it() {
        let p = TransformPlan::compile(
            "typescript",
            "try {value.x=JSON.parse(value.a)} catch(e){} return value",
            true,
        )
        .unwrap();
        for (input, want) in [
            (r#""k":{"x":true}"#, r#""k":{"x":true}"#),
            (r#""k":{"x":true,"a":"!"}"#, r#""k":{"x":true,"a":"!"}"#),
            (
                r#""k":{"x":true,"a":"null"}"#,
                r#""k":{"x":null,"a":"null"}"#,
            ),
        ] {
            let mut out = Vec::new();
            assert!(p.apply(input.as_bytes(), 0, 1, &mut out));
            assert_eq!(out, want.as_bytes());
        }
    }

    #[test]
    fn dependent_edits_and_missing_python_deletion_require_runtime() {
        assert!(TransformPlan::compile(
            "javascript",
            "item.x=undefined; item.y=item.x; return item",
            false
        )
        .is_none());
        let p = TransformPlan::compile("python", "del item['x']\nreturn item", false).unwrap();
        let mut out = vec![42];
        assert!(!p.apply(b"{}", 0, 1, &mut out));
        assert_eq!(out, [42]);
    }
}
