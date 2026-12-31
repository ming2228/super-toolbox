// Static calls only. Reuse the decoder's existing guard parser so catch
// boundaries, variable bindings and failure edits remain language-specific.
use super::{catch_dialects, field_edits, parse_field, serialize, split, MAX_BYTES};

pub(super) struct Call {
    lang: String,
    parse: bool,
    roundtrip: bool,
    indent: usize,
    cache: parse_field::DecodeCache,
}
fn args<'a>(s: &'a str, name: &str) -> Option<&'a str> {
    s.strip_prefix(name)?
        .strip_prefix('(')?
        .strip_suffix(')')
        .map(str::trim)
}

impl Call {
    pub fn parse<'a>(lang: &str, s: &'a str) -> Option<(Self, &'a str)> {
        let mut call = Self {
            lang: lang.to_owned(),
            parse: false,
            roundtrip: false,
            indent: 0,
            cache: Default::default(),
        };
        let (stringify, parse) = match lang {
            "javascript" | "typescript" => ("JSON.stringify", "JSON.parse"),
            "python" => ("json.dumps", "json.loads"),
            "ruby" => ("JSON.generate", "JSON.parse"),
            "php" => ("json_encode_exact", "json_decode_exact"),
            "lua" => ("stringifyJson", "tryParseJson"),
            _ => return None,
        };
        let js = matches!(lang, "javascript" | "typescript");
        if js {
            if let Some(inner) = args(s, parse) {
                let raw = args(inner, stringify)?;
                if split(raw, ",")?.len() != 1 {
                    return None;
                }
                call.roundtrip = true;
                return Some((call, raw));
            }
        }
        let list = split(args(s, stringify)?, ",")?;
        let value = match list.as_slice() {
            [value] => *value,
            [value, "null", n]
                if js
                    && matches!(
                        *n,
                        "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "10"
                    ) =>
            {
                call.indent = n.parse().ok()?;
                *value
            }
            _ => return None,
        };
        if lang != "lua" {
            if let Some(inner) = args(value, parse) {
                if split(inner, ",")?.len() != 1 {
                    return None;
                }
                call.parse = true;
                return Some((call, inner));
            }
        }
        Some((call, value))
    }
    pub fn write(&self, value: &str, out: &mut Vec<u8>) -> Option<bool> {
        self.cache.append(value, out, |buf| {
            if self.roundtrip {
                serialize::roundtrip(value, &self.lang, buf)?;
                Some(true)
            } else {
                serialize::encode(value, &self.lang, self.parse, self.indent, buf)
            }
        })
    }
}

pub(super) struct Assignment {
    call: Call,
    source: String,
    target: String,
    suffix: Vec<u8>,
    failure: Option<Vec<field_edits::Edit>>,
}

impl Assignment {
    pub fn compile(lang: &str, code: &str, object: bool) -> Option<Self> {
        let code = code.trim();
        if code.len() > 4096 || code.contains(['\0', '\u{2028}', '\u{2029}']) {
            return None;
        }
        let js = matches!(lang, "javascript" | "typescript");
        let root = if object { "value" } else { "item" };
        let guarded = match lang {
            "ruby" => code.starts_with("begin"),
            "lua" => code.starts_with("local "),
            _ => code.starts_with("try"),
        };
        let (lhs, rest) = if lang == "lua" && guarded {
            let pos = code.find("then")? + 4;
            let eq = pos + code[pos..].find('=')?;
            (&code[..eq], &code[eq + 1..])
        } else {
            code.split_once('=')?
        };
        let rest = rest.trim_start_matches([' ', '\t']);
        let mut depth = 0usize;
        let mut stop = None;
        for (i, b) in rest.bytes().enumerate() {
            match b {
                b'(' => depth += 1,
                b')' => {
                    depth = depth.checked_sub(1)?;
                    if depth == 0 {
                        stop = Some(i + 1);
                        break;
                    }
                }
                b'\r' | b'\n' => return None,
                _ => {}
            }
        }
        let (expr, tail) = rest.split_at(stop?);
        let (mut call, src) = Call::parse(lang, expr)?;
        let (dst, source, body) = if !guarded {
            let root = if lang == "php" {
                format!("${root}")
            } else {
                root.to_owned()
            };
            let tail = tail.trim_start_matches([' ', '\t']);
            if lang == "php" && !tail.starts_with(';') {
                return None;
            }
            if !tail.starts_with([';', '\r', '\n']) {
                return None;
            }
            let tail = tail
                .strip_prefix(';')
                .unwrap_or(tail)
                .trim_start_matches(['\r', '\n']);
            if lang == "python" && tail.starts_with([' ', '\t']) {
                return None;
            }
            let tail = tail.trim();
            let tail = if lang == "php" {
                tail.strip_suffix(';')?
            } else {
                tail.strip_suffix(';').unwrap_or(tail)
            };
            if crate::expr::lex(tail).ok()? != ["return", root.as_str()] {
                return None;
            }
            let field = |path: &str| {
                let tokens = crate::expr::lex(path).ok()?;
                if lang == "ruby" && !path.starts_with(&format!("{root}[")) {
                    return None;
                }
                Some(field_edits::field(lang, &root, &tokens)?.to_owned())
            };
            (field(lhs)?, field(src)?, String::new())
        } else if js {
            let decoder = format!("{lhs}=JSON.parse({src}){tail}");
            parse_field::compile(&decoder, object)?
        } else {
            let rhs = match lang {
                "python" if call.parse => format!("json.loads({src}, parse_float=_decimal)"),
                "ruby" if call.parse => format!("JSON.parse({src}, decimal_class: ToolboxDecimal)"),
                "php" if call.parse => format!("json_decode_exact({src})"),
                "lua" if matches!(src, "parsed" | "decoded") => {
                    call.parse = true;
                    src.to_owned()
                }
                _ => return None,
            };
            catch_dialects::compile(lang, &format!("{lhs}={rhs}{tail}"), object)?
        };
        field_edits::safe(&dst)?;
        field_edits::safe(&source)?;
        let failure = if !guarded {
            None
        } else if body.trim().is_empty() {
            Some(vec![])
        } else {
            let result = if lang == "php" {
                format!("return ${root};")
            } else {
                format!("return {root}")
            };
            Some(field_edits::compile(
                lang,
                &format!("{body}\n{result}"),
                object,
            )?)
        };
        let suffix = format!(",\"{dst}\":").into_bytes();
        Some(Self {
            call,
            source,
            target: dst,
            suffix,
            failure,
        })
    }

    pub fn write(&self, raw: &str, out: &mut Vec<u8>) -> Option<()> {
        // Both spans refer to the same already validated source member.
        // New keys can be appended without re-encoding the entire object.
        let (mut source, mut target) = (None, None);
        field_edits::fields(raw, |name, _, token| {
            if name == self.source {
                source = Some(token)
            }
            if name == self.target {
                target = Some(token)
            }
            Some(())
        })?;
        #[cfg(any(target_arch = "wasm32", test))]
        if source.is_none() {
            crate::sample::fail("序列化输入字段不存在");
        }
        let source = source?;
        let start = out.len();
        let tail = if let Some(old) = target {
            let pos = old.as_ptr() as usize - raw.as_ptr() as usize;
            out.extend_from_slice(&raw.as_bytes()[..pos]);
            &raw.as_bytes()[pos + old.len()..]
        } else {
            out.extend_from_slice(raw.strip_suffix('}')?.as_bytes());
            out.extend_from_slice(&self.suffix);
            b"}".as_slice()
        };
        if self.call.write(source, out)? {
            if out.len() - start + tail.len() > MAX_BYTES {
                return None;
            }
            out.extend_from_slice(tail);
        } else {
            out.truncate(start);
            #[cfg(any(target_arch = "wasm32", test))]
            if self.failure.is_some() {
                crate::sample::handled();
            } else {
                crate::sample::fail("JSON 解析失败，输入字符串不是有效的 JSON");
            }
            let edits = self.failure.as_ref()?;
            if edits.is_empty() {
                out.extend_from_slice(raw.as_bytes())
            } else {
                field_edits::rewrite(raw, edits, out)?
            }
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use crate::TransformPlan;
    #[test]
    fn independent_assignments_keep_slot_or_append() {
        for (lang, code) in [
            (
                "javascript",
                "item.copy = JSON.stringify(item.a); return item",
            ),
            (
                "typescript",
                "item.copy = JSON.stringify(item.a)\nreturn item",
            ),
            (
                "python",
                "item['copy'] = json.dumps(item['a'])\nreturn item",
            ),
            (
                "ruby",
                "item['copy'] = JSON.generate(item['a'])\nreturn item",
            ),
            (
                "php",
                "$item->copy = json_encode_exact($item->a); return $item;",
            ),
            ("lua", "item.copy = stringifyJson(item.a)\nreturn item"),
        ] {
            let plan = TransformPlan::compile(lang, code, false).unwrap();
            for (row, expected) in [
                (r#"{"a":null}"#, r#"{"a":null,"copy":"null"}"#),
                (
                    r#"{"copy":0,"a":[true]}"#,
                    r#"{"copy":"[true]","a":[true]}"#,
                ),
            ] {
                let mut output = vec![];
                assert!(plan.apply(row.as_bytes(), 0, 1, &mut output), "{lang}");
                assert_eq!(output, expected.as_bytes());
            }
            let mut output = vec![1];
            assert!(!plan.apply(b"{}", 0, 1, &mut output));
            assert_eq!(output, [1]);
        }
    }
    #[test]
    fn errors_without_a_guard_must_reach_the_runtime() {
        let p = TransformPlan::compile(
            "javascript",
            "value.x=JSON.stringify(JSON.parse(value.y)); return value",
            true,
        )
        .unwrap();
        let mut output = vec![0];
        assert!(!p.apply(br#""a":{"y":"!bad"}"#, 0, 1, &mut output));
        assert_eq!(output, [0]);
        for code in [
            "item.a=JSON.stringify(item.a,cb); return item",
            "item.a=JSON.stringify(item.a)\nreturn\nitem",
            "try{item.a=JSON.stringify(JSON.parse(item.x))}catch(e){item.a=e.message}return item",
            "item.a=JSON.stringify(item.a); sideEffect(); return item",
        ] {
            assert!(
                TransformPlan::compile("javascript", code, false).is_none(),
                "{code}"
            );
        }
    }
}
