//! Preserve source offsets for diagnostics. Mask comments, continuations
//! and unambiguous trailing commas with spaces. Unsupported literal forms
//! stay with the original parser.
use std::borrow::Cow;

pub(crate) fn normalize<'a>(lang: &str, code: &'a str) -> Cow<'a, str> {
    // Parenthesized JS arithmetic can be laid out across lines. Keep the
    // same scalar evaluator after formatting. Never cross an ASI boundary
    // following return, nor rewrite strings, comments or multiple statements.
    if matches!(lang, "javascript" | "typescript")
        && code.len() <= 4096
        && code.contains(['\n', '\r'])
    {
        if let Some(body) = code
            .trim()
            .trim_end_matches(';')
            .trim_end()
            .strip_prefix("return")
            .map(|s| s.trim_start_matches([' ', '\t']))
            .and_then(|s| s.strip_prefix('('))
            .and_then(|s| s.strip_suffix(')'))
        {
            if body.bytes().all(|c| {
                c.is_ascii_alphanumeric()
                    || c.is_ascii_whitespace()
                    || matches!(
                        c,
                        b'_' | b'.' | b'+' | b'-' | b'*' | b'%' | b'<' | b'>' | b'=' | b'!'
                    )
            }) && !body.contains("++")
                && !body.contains("--")
            {
                return Cow::Owned(code.replace(['\n', '\r'], " "));
            }
        }
    }
    if code.len() > 4096
        || !matches!(lang, "python" | "ruby" | "lua" | "php")
        || code.contains(['\0', '\u{2028}', '\u{2029}'])
        || !(code.contains('\n')
            || match lang {
                "lua" => code.contains("--"),
                "php" => code.contains('#') || code.contains("//") || code.contains("/*"),
                _ => code.contains('#'),
            })
    {
        return Cow::Borrowed(code);
    }
    scan(lang, code).map_or(Cow::Borrowed(code), Cow::Owned)
}

fn continues(lang: &str, nested: bool, left: &str, right: &str) -> bool {
    let operator = |s| {
        matches!(
            s,
            "+" | "-"
                | "*"
                | "/"
                | "%"
                | "="
                | ">"
                | "<"
                | "~"
                | "|"
                | "&"
                | "."
                | ","
                | ":"
                | "and"
                | "or"
        )
    };
    match lang {
        "python" => nested,
        "php" => left != ";",
        "lua" => {
            nested
                || operator(left)
                || operator(right)
                || matches!(left, "return" | "local" | "not" | "#" | "in" | "for")
                || matches!(right, "(" | "[" | "in" | "do" | "then")
        }
        // Ruby parentheses and blocks may contain multiple statements.
        // In particular, a leading + or - can start a new unary expression.
        "ruby" => {
            operator(left)
                || matches!(left, "(" | "[" | "{" | "not" | "?" | "!")
                || matches!(right, ")" | "]" | "}" | ".")
        }
        _ => false,
    }
}

fn scan(lang: &str, code: &str) -> Option<String> {
    let mut out = code.as_bytes().to_vec();
    let mut stack = Vec::new();
    let mut end = 0;
    let mut prev = "";
    let mut i = 0;
    while i < code.len() {
        let s = &code[i..];
        let b = s.as_bytes()[0];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if lang == "php" && s.starts_with("/*") {
            let n = s[2..].find("*/")? + 4;
            out[i..i + n].fill(b' ');
            i += n;
            continue;
        }
        if lang == "lua" && s.starts_with("--[[") {
            let n = s[4..].find("]]")? + 6;
            out[i..i + n].fill(b' ');
            i += n;
            continue;
        }
        if (lang != "lua" && b == b'#')
            || (lang == "lua" && s.starts_with("--"))
            || (lang == "php" && s.starts_with("//"))
        {
            let n = s.find(['\r', '\n']).unwrap_or(s.len());
            if (lang == "lua" && s.starts_with("--[="))
                || (lang == "php" && (s.starts_with("#[") || s[..n].contains("?>")))
            {
                return None;
            }
            out[i..i + n].fill(b' ');
            i += n;
            continue;
        }
        if matches!(lang, "python" | "ruby") && b == b'\\' {
            let n = if s.starts_with("\\\r\n") {
                3
            } else if s.starts_with("\\\n") {
                2
            } else {
                return None;
            };
            out[i..i + n].fill(b' ');
            i += n;
            continue;
        }
        if (lang == "lua" && (s.starts_with("[[") || s.starts_with("[=")))
            || (matches!(lang, "ruby" | "php") && s.starts_with("<<"))
            || (lang == "ruby" && (s.starts_with("=begin") || s.starts_with("__END__")))
        {
            return None;
        }
        // A # or delimiter inside a Ruby regexp or percent literal
        // is data. Only the existing gsub patterns are understood here.
        if lang == "ruby"
            && matches!(b, b'/' | b'%')
            && matches!(
                prev,
                "" | "return" | "(" | "[" | "{" | "=" | "," | "|" | ":" | "?"
            )
            && !["/[0-9]+/", "/[a-z]+/", "/[A-Z]+/"]
                .iter()
                .any(|p| s.starts_with(p))
        {
            return None;
        }
        let n = match b {
            b'\'' | b'"' => {
                let close = s[1..].find(b as char)? + 1;
                if s[1..close].contains(['\\', '\r', '\n']) || s.as_bytes().starts_with(&[b, b, b])
                {
                    return None;
                }
                close + 1
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'$' => s
                .bytes()
                .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$'))
                .count(),
            b'`' => return None,
            _ if b.is_ascii_punctuation() => 1,
            _ => return None,
        };
        let token = &s[..n];
        if token == "," && matches!(prev, "(" | "[" | "{" | ",") {
            return None;
        }
        if end != 0 && continues(lang, !stack.is_empty(), prev, token) {
            out[end..i].fill(b' ');
        }
        match token {
            "(" | "[" | "{" => {
                // Python item[x,] indexes with a tuple, and (x,) constructs
                // one. Only discard a comma in a literal list or call.
                let value = prev.ends_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
                    && !matches!(prev, "return" | "in" | "and" | "or" | "not" | "else")
                    || matches!(prev, ")" | "]" | "}")
                    || prev.ends_with(['\'', '"']);
                let trailing = match token {
                    "(" => lang != "lua" && value,
                    "[" => lang != "lua" && !value,
                    _ => true,
                };
                stack.push((token, trailing));
            }
            ")" | "]" | "}" => {
                let (open, trailing) = stack.pop()?;
                if !matches!((open, token), ("(", ")") | ("[", "]") | ("{", "}")) {
                    return None;
                }
                if prev == "," && trailing {
                    out[end - 1] = b' ';
                }
            }
            _ => {}
        }
        // A suffix on a Ruby method name is not a ternary or negation.
        prev = if lang == "ruby"
            && matches!(token, "?" | "!")
            && end == i
            && prev.ends_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
        {
            "method"
        } else {
            token
        };
        i += n;
        end = i;
    }
    if !stack.is_empty() || out == code.as_bytes() {
        return None;
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::normalize;
    use crate::transform::ir::compile;

    #[test]
    fn dialects_compile_multiline_programs() {
        for (lang, source, result) in [
            (
                "python",
                "n = (\r\n  item[0] + # 注释\r\n  item[1]\r\n)\nreturn [\n  n,\n  n + 1,\n]",
                "[5,6]",
            ),
            ("python", "return item[0] + \\\n   item[1]", "5"),
            (
                "python",
                "s=0\nfor v in item: # sum\n    s += (\n        v\n    )\nreturn s",
                "5",
            ),
            (
                "php",
                "return\narray_map(\n fn($v) => /* test\n */ $v + 1, // comment\n $item,\n);",
                "[3,4]",
            ),
            (
                "php",
                "$s=0;\nforeach ($item as $v) {\n $s += $v;\n}\nreturn $s;",
                "5",
            ),
            (
                "ruby",
                "return item\n .map { |x| # 注释\n  x +\n    1\n }",
                "[3,4]",
            ),
            (
                "ruby",
                "n = item[0] +\n  item[1]\nreturn [\n n,\n n + 1,\n]",
                "[5,6]",
            ),
            (
                "lua",
                "local s=0\nfor _,v in ipairs(\n item\n) do\n s=s + -- sum\n v\nend\nreturn s",
                "5",
            ),
            (
                "lua",
                "local n = --[[ hello\n ]]\n item[1]\n + item[2]\nreturn\n {\n   n, n+1,\n }",
                "[5,6]",
            ),
        ] {
            assert_eq!(normalize(lang, source).len(), source.len());
            assert_eq!(
                compile(lang, source, "", false)
                    .and_then(|p| p.result("[2,3]", None, 0, 1))
                    .as_deref(),
                Some(result),
                "{lang}: {source}"
            );
        }
    }

    #[test]
    fn significant_newlines_and_literals() {
        for (lang, source) in [
            ("python", "return\nitem"),
            ("python", "return item\n+ 1"),
            ("python", "return (item,)"),
            ("python", "return item[0,]"),
            ("ruby", "return item\n[1]"),
            ("ruby", "return (item\n+ 1)"),
            ("ruby", "return item.map { |v| v\n-1 }"),
            ("ruby", "return item.gsub(/x#y/,\n 'z')"),
            ("ruby", "return item.empty?\n-1"),
            ("ruby", "return %q{\n#foo\n}"),
            ("python", "return [\n,]"),
            ("lua", "return [[--\n]]"),
            ("php", "return '/*\n*/';"),
            ("python", "return '''\n#foo\n'''"),
        ] {
            assert_eq!(normalize(lang, source), source);
        }
        for src in ["return (\n item,\n)", "return item[\n 0,\n]"] {
            assert_eq!(normalize("python", src), src.replace('\n', " "));
            assert!(compile("python", src, "", false).is_none());
        }
        let src = "return [\n  'http://x/#foo', '--', '/* */'\n];";
        assert_eq!(normalize("php", src), src.replace('\n', " "));
    }
}

#[test]
fn js_grouping_preserves_return_boundaries() {
    for lang in ["javascript", "typescript"] {
        assert_eq!(
            normalize(lang, "return (\nitem.x *\n2\n);"),
            "return ( item.x * 2 );"
        );
        for code in [
            "return\n(item.x * 2)",
            "return (\nitem.x // ignore\n)",
            "return (\n'a\\nb'\n)",
        ] {
            assert_eq!(normalize(lang, code), code);
        }
    }
}
