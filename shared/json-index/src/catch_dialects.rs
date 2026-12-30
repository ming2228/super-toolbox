//! Only recognize guards whose exception boundary and decoder are known.
//! The caller compiles the failure body as independent field edits; if any
//! statement is unsupported the entire script stays in the original engine.
use crate::expr::lex;

type Guard = (String, String, String);

pub(super) fn compile(lang: &str, code: &str, object: bool) -> Option<Guard> {
    if code.len() > 4096 || code.contains(['\u{2028}', '\u{2029}', '\0']) {
        return None;
    }
    let root = if object { "value" } else { "item" };
    match lang {
        "python" => python(code, root),
        "ruby" => ruby(code, root),
        "php" => php(code, &format!("${root}")),
        "lua" => lua(code, root),
        _ => None,
    }
}

fn name(key: &str) -> Option<String> {
    (key.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && key != "__proto__")
        .then(|| key.to_owned())
}

fn quoted(key: &str) -> Option<String> {
    if !key.starts_with(['\'', '"']) {
        return None;
    }
    name(key.get(1..key.len() - 1)?)
}

fn indented(line: &str) -> Option<(&str, &str)> {
    let stmt = line.trim_start_matches(' ');
    let indent = &line[..line.len() - stmt.len()];
    (!indent.is_empty()).then_some((indent, stmt))
}

fn python(code: &str, root: &str) -> Option<Guard> {
    // Respect indentation: an unconditional edit after except must never
    // become conditional merely because its whitespace was normalized.
    let mut lines = code.lines().map(str::trim_end).filter(|s| !s.is_empty());
    if lines.next()? != "try:" || lex(lines.next_back()?).ok()? != ["return", root] {
        return None;
    }
    if code
        .lines()
        .rev()
        .find(|s| !s.trim().is_empty())?
        .starts_with(char::is_whitespace)
    {
        return None;
    }
    let (_, stmt) = indented(lines.next()?)?;
    let tokens = lex(stmt).ok()?;
    let [lhs, "[", dst, "]", "=", "json", ".", "loads", "(", rhs, "[", src, "]", ",", "parse_float", "=", "_decimal", ")"] =
        tokens.as_slice()
    else {
        return None;
    };
    if *lhs != root || *rhs != root || !matches!(lines.next()?, "except Exception:" | "except:") {
        return None;
    }
    let (indent, first) = indented(lines.next()?)?;
    let mut body = vec![first];
    for line in lines {
        let (spaces, stmt) = indented(line)?;
        if spaces != indent {
            return None;
        }
        body.push(stmt);
    }
    let failure = if body == ["pass"] {
        String::new()
    } else {
        body.join("\n")
    };
    Some((quoted(dst)?, quoted(src)?, failure))
}

fn ruby(code: &str, root: &str) -> Option<Guard> {
    let mut lines = code.lines().map(str::trim).filter(|s| !s.is_empty());
    if lines.next()? != "begin"
        || lex(lines.next_back()?).ok()? != ["return", root]
        || lines.next_back()? != "end"
    {
        return None;
    }
    let tokens = lex(lines.next()?).ok()?;
    let [lhs, "[", dst, "]", "=", "JSON", ".", "parse", "(", rhs, "[", src, "]", ",", "decimal_class", ":", "ToolboxDecimal", ")"] =
        tokens.as_slice()
    else {
        return None;
    };
    if *lhs != root || *rhs != root || !matches!(lines.next()?, "rescue" | "rescue StandardError") {
        return None;
    }
    // Ruby can interpret a spaced subscript as a method argument.
    for i in [0, 9, 14] {
        if tokens[i].as_ptr().wrapping_add(tokens[i].len()) != tokens[i + 1].as_ptr() {
            return None;
        }
    }
    let failure = lines.collect::<Vec<_>>().join("\n");
    Some((quoted(dst)?, quoted(src)?, failure))
}

// Extract the original text inside token boundaries without reconstructing
// strings or changing operator spacing. Both tokens are slices from lex().
fn between(code: &str, left: &str, right: &str) -> Option<String> {
    let base = code.as_ptr() as usize;
    let from = (left.as_ptr() as usize).checked_sub(base)? + left.len();
    let to = (right.as_ptr() as usize).checked_sub(base)?;
    Some(code.get(from..to)?.trim().to_owned())
}

fn php(code: &str, root: &str) -> Option<Guard> {
    let normalized = code.replace(['\r', '\n'], " ");
    let tokens = lex(&normalized).ok()?;
    let ["try", "{", lhs, "->", dst, "=", "json_decode_exact", "(", rhs, "->", src, ")", ";", "}", "catch", "(", "Throwable", var, ")", "{", body @ .., "}", "return", result, ";"] =
        tokens.as_slice()
    else {
        return None;
    };
    if *lhs != root
        || *rhs != root
        || *result != root
        || !matches!(*var, "$e" | "$error")
        || (!body.is_empty() && body.last() != Some(&";"))
    {
        return None;
    }
    let failure = between(&normalized, tokens[19], tokens[tokens.len() - 4])?;
    Some((name(dst)?, name(src)?, failure))
}

fn lua(code: &str, root: &str) -> Option<Guard> {
    let normalized = code.replace(['\r', '\n'], " ");
    let tokens = lex(&normalized).ok()?;
    let tokens = tokens.strip_suffix(&[";"]).unwrap_or(&tokens);
    let ["local", "ok", ",", parsed, "=", "tryParseJson", "(", rhs, ".", src, ")", tail @ ..] =
        tokens
    else {
        return None;
    };
    let tail = tail.strip_prefix(&[";"]).unwrap_or(tail);
    let ["if", "ok", "then", lhs, ".", dst, "=", arg, branch @ .., "end", "return", result] = tail
    else {
        return None;
    };
    if *lhs != root
        || *rhs != root
        || *result != root
        || *parsed != *arg
        || !matches!(*parsed, "parsed" | "decoded")
    {
        return None;
    }
    for key in [*dst, *src] {
        if "and break do else elseif end false for function goto if in local nil not or repeat return then true until while".split_whitespace().any(|k|k==key) {return None;}
    }
    let branch = branch.strip_prefix(&[";"]).unwrap_or(branch);
    let failure = match branch {
        [] => String::new(),
        ["else", ..] => between(&normalized, branch[0], tail[tail.len() - 3])?,
        _ => return None,
    };
    Some((name(dst)?, name(src)?, failure))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catch_boundaries() {
        let py="try:\n    item['a'] = json.loads(item['b'], parse_float=_decimal)\nexcept Exception:\n    item['a'] = None\nreturn item";
        let rb="begin\n  item['a'] = JSON.parse(item['b'], decimal_class: ToolboxDecimal)\nrescue StandardError\n  item['a'] = nil\nend\nreturn item";
        let php="try { $item->a = json_decode_exact($item->b); } catch (Throwable $e) { unset($item->a); } return $item;";
        let lua="local ok, parsed = tryParseJson(item.b)\nif ok then item.a = parsed else item.a = null end\nreturn item";
        for (lang, script, body) in [
            ("python", py, "item['a'] = None"),
            ("ruby", rb, "item['a'] = nil"),
            ("php", php, "unset($item->a);"),
            ("lua", lua, "item.a = null"),
        ] {
            assert_eq!(
                compile(lang, script, false),
                Some(("a".into(), "b".into(), body.into()))
            );
            assert!(compile(lang, script, true).is_none());
            assert!(compile(
                lang,
                &script
                    .replace("return item", "return item.x")
                    .replace("return $item", "return $item->x"),
                false
            )
            .is_none());
        }
        assert!(compile(
            "python",
            &py.replace("    item['a'] = None", "    pass\nitem['a'] = None"),
            false
        )
        .is_none());
        assert!(compile(
            "ruby",
            &rb.replace("rescue StandardError", "rescue JSON::ParserError"),
            false
        )
        .is_none());
        assert!(compile("php", &php.replace("$e)", "$item)"), false).is_none());
        assert!(compile("lua", &lua.replace("then", "or true then"), false).is_none());
    }
}
