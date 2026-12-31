//! Guard boundaries are parsed in the source dialect. Only the jump targets
//! and typed expressions are shared. Never speculate on handler types.
use super::super::super::split;
use super::{exceeded, expression, mark, statement, target, tokens, E, S};

pub(super) fn candidate(lang: &str, code: &str) -> bool {
    match lang {
        "python" => code.lines().any(|l| l.trim() == "try:"),
        "ruby" => code
            .lines()
            .any(|l| l.trim() == "begin" || l.trim_start().starts_with("begin;")),
        "php" => code.contains("try") && code.contains("catch") && code.contains('{'),
        "lua" => code.contains("tryParseJson") && code.contains("then"),
        _ => false,
    }
}

struct Guard {
    start: usize,
    handler: Option<usize>,
    indent: usize,
    body: Option<usize>,
}
#[derive(Default)]
struct Builder {
    steps: Vec<S>,
    stack: Vec<Guard>,
    lines: Vec<usize>,
    line: usize,
    count: usize,
}
impl Builder {
    fn push(&mut self, s: S) -> Option<()> {
        if matches!(self.steps.last(), Some(S::Return(_))) {
            return None;
        }
        if !matches!(s, S::EndTry) {
            self.count += 1;
            if self.count > 128 {
                return exceeded(128);
            }
        }
        self.steps.push(s);
        self.lines.push(self.line);
        Some(())
    }
    fn open(&mut self, indent: usize) -> Option<()> {
        self.stack.push(Guard {
            start: self.steps.len(),
            handler: None,
            indent,
            body: None,
        });
        self.push(S::Try(0))
    }
    fn catch(&mut self) -> Option<()> {
        let g = self.stack.last_mut()?;
        if g.handler.is_some() {
            return None;
        }
        let at = self.steps.len();
        self.steps[g.start] = S::Try(at);
        g.handler = Some(at);
        g.body = None;
        self.push(S::Catch(0))
    }
    fn catch_json(&mut self) -> Option<()> {
        let start = self.stack.last()?.start;
        // Leave unrelated, selectively typed handlers with the runtime.
        if !self.steps[start+1..].iter().any(|s| matches!(s,
            S::Put(_,_,E::Call(name,None,_))|S::Evaluate(E::Call(name,None,_))
            if matches!(name.as_str(),"__guard_parse"|"json.loads"|"json_decode_exact"|"JSON.parse"))){return None}
        self.catch()?;
        *self.steps.last_mut()? = S::CatchJson(0);
        Some(())
    }
    fn close(&mut self) -> Option<()> {
        let g = self.stack.pop()?;
        let at = g.handler?;
        self.steps[at] = if matches!(self.steps[at], S::CatchJson(_)) {
            S::CatchJson(self.steps.len())
        } else {
            S::Catch(self.steps.len())
        };
        self.push(S::EndTry)
    }
    fn position(&mut self, source: &str, original: &str, token: &str) -> Option<()> {
        let at = (token.as_ptr() as usize).checked_sub(source.as_ptr() as usize)?;
        mark(original, original.get(at..)?);
        self.line = 1 + original[..at].bytes().filter(|b| *b == b'\n').count();
        Some(())
    }
    fn action(&mut self, lang: &str, stmt: &str) -> Option<()> {
        if stmt.is_empty() {
            return Some(());
        }
        if lang == "python" && stmt == "pass" {
            return Some(());
        }
        if let Some(deletion) = remove(lang, stmt) {
            return self.push(deletion);
        }
        if !self.stack.is_empty() && lang != "lua" {
            if let Some(call) = decode(lang, stmt) {
                return self.push(S::Evaluate(call));
            }
            if !stmt.contains('=') {
                if let Some(call @ E::Call(_, None, _)) = expression(lang, stmt) {
                    return self.push(S::Evaluate(call));
                }
            }
        }
        let s = if let Some((lhs, rhs)) = stmt.split_once('=') {
            let (path, op) = ["+", "-", "*", "/", "%"]
                .into_iter()
                .find_map(|op| lhs.strip_suffix(op).map(|p| (p.trim(), Some(op))))
                .unwrap_or((lhs.trim(), None));
            if let Some((root, key)) = target(lang, path) {
                let expr = decode(lang, rhs.trim()).or_else(|| expression(lang, rhs.trim()))?;
                let expr = if let Some(op) = op {
                    // Lua has no compound assignment. Python mutates a list in
                    // place for += or *=, so rely on the VM for those forms.
                    if lang == "lua" || (lang == "python" && matches!(op, "+" | "*")) {
                        return None;
                    }
                    E::Binary(op.into(), Box::new(expression(lang, path)?), Box::new(expr))
                } else {
                    expr
                };
                S::Put(root.into(), key.into(), expr)
            } else {
                statement(lang, stmt)?
            }
        } else {
            statement(lang, stmt)?
        };
        // A binding in only one branch is not necessarily initialized later.
        if !self.stack.is_empty() && !matches!(s, S::Put(..) | S::Delete(..)) {
            return None;
        }
        if matches!(&s,S::Bind(name,..) if matches!(name.as_str(),"ok"|"success"|"parsed"|"decoded"|"e"|"error"|"_decimal"|"ToolboxDecimal"|"tryParseJson"|"json_decode_exact"))
        {
            return None;
        }
        self.push(s)
    }
    fn python(&mut self, line: &str) -> Option<()> {
        let text = line.trim_start_matches(' ');
        let indent = line.len() - text.len();
        if text.starts_with(char::is_whitespace) {
            return None;
        }
        while let Some(g) = self.stack.last() {
            if indent > g.indent {
                break;
            }
            if g.body.is_none() {
                return None;
            }
            if g.handler.is_none() {
                return if indent == g.indent
                    && matches!(text, "except ValueError:" | "except json.JSONDecodeError:")
                {
                    self.catch_json()
                } else if indent == g.indent && matches!(text, "except Exception:" | "except:") {
                    self.catch()
                } else {
                    None
                };
            }
            self.close()?;
        }
        if let Some(g) = self.stack.last_mut() {
            if *g.body.get_or_insert(indent) != indent {
                return None;
            }
        } else if indent != 0 {
            return None;
        }
        if text == "try:" {
            return self.open(indent);
        }
        for part in split(text, ";")? {
            self.action("python", part)?
        }
        Some(())
    }
    fn php(&mut self, src: &str, original: &str) -> Option<()> {
        let mut expecting = false;
        let mut quoted = None;
        let mut start = 0;
        for (i, b) in src.bytes().enumerate() {
            if let Some(q) = quoted {
                if b == q {
                    quoted = None
                }
                if b == b'\\' {
                    return None;
                }
                continue;
            }
            if matches!(b, b'\'' | b'"') {
                quoted = Some(b);
                continue;
            }
            if !matches!(b, b'{' | b'}' | b';') {
                continue;
            }
            let token = src[start..i].trim();
            start = i + 1;
            self.position(src, original, token)?;
            if expecting {
                if b != b'{' {
                    return None;
                }
                match tokens(token)?.as_slice() {
                    ["catch", "(", "JsonException" | "Exception", ")"]
                    | ["catch", "(", "JsonException" | "Exception", "$e" | "$error", ")"] => {
                        self.catch_json()?
                    }
                    ["catch", "(", "Throwable", ")"]
                    | ["catch", "(", "Throwable", "$e" | "$error", ")"] => self.catch()?,
                    _ => return None,
                }
                expecting = false;
            } else if b == b'{' && token == "try" {
                self.open(0)?
            } else if b == b'}' && token.is_empty() {
                if self.stack.last()?.handler.is_some() {
                    self.close()?
                } else {
                    expecting = true
                }
            } else if b == b';' {
                self.action("php", token)?
            } else {
                return None;
            }
        }
        (src[start..].trim().is_empty() && !expecting).then_some(())
    }
}

// Only deletion forms where an absent key is a no-op are interchangeable.
fn remove(lang: &str, stmt: &str) -> Option<S> {
    let t = tokens(stmt)?;
    let lhs = match (lang, t.as_slice()) {
        ("python", [root, ".", "pop", "(", key, ",", "None", ")"])
        | ("ruby", [root, ".", "delete", "(", key, ")"]) => format!("{root}[{key}]"),
        ("php", ["unset", "(", root, "->", key, ")"]) => format!("{root}->{key}"),
        ("lua", [root, ".", key, "=", "nil"]) => format!("{root}.{key}"),
        _ => return None,
    };
    let (root, key) = target(lang, &lhs)?;
    Some(S::Delete(root.into(), key.into()))
}

// Only the runtime's exact-number forms may bypass the usual floating-point
// precision checks. Calls with other options stay on their existing paths.
fn decode(lang: &str, rhs: &str) -> Option<E> {
    let t = tokens(rhs)?;
    let arg = match (lang, t.as_slice()) {
        (
            "python",
            ["json", ".", "loads", "(", arg @ .., ",", "parse_float", "=", "_decimal" | "Decimal", ")"],
        )
        | (
            "ruby",
            ["JSON", ".", "parse", "(", arg @ .., ",", "decimal_class", ":", "ToolboxDecimal" | "BigDecimal", ")"],
        )
        | ("php", ["json_decode_exact", "(", arg @ .., ")"]) => arg,
        _ => return None,
    };
    if lang == "ruby"
        && (arg.len() != 4 || arg[0].as_ptr().wrapping_add(arg[0].len()) != arg[1].as_ptr())
    {
        return None;
    }
    let input = arg.concat();
    if target(lang, &input).is_none() {
        return None;
    }
    Some(E::Call(
        "__guard_parse".into(),
        None,
        vec![expression(lang, &input)?],
    ))
}

// Lua deliberately keeps pcall private. Recognize the sandbox's actual
// (ok, parsed) pair and require the first success action to store the value.
fn lua(b: &mut Builder, src: &str, original: &str) -> Option<()> {
    let mut pending = None;
    let mut body = None;
    for line in src.lines() {
        for stmt in split(line, ";")? {
            if stmt.is_empty() {
                continue;
            }
            b.position(src, original, stmt)?;
            let mut text = stmt;
            if let Some((flag, name, input)) = pending.take() {
                let t = tokens(stmt)?;
                let ["if", cond, "then", ..] = t.as_slice() else {
                    return None;
                };
                if *cond != flag {
                    return None;
                }
                body = Some((name, input));
                text = stmt[(t[2].as_ptr() as usize - stmt.as_ptr() as usize + 4)..].trim();
            }
            while !text.is_empty() {
                b.position(src, original, text)?;
                let t = tokens(text)?;
                if let ["local", flag, ",", name, "=", "tryParseJson", "(", arg @ .., ")"] =
                    t.as_slice()
                {
                    if !matches!(*flag, "ok" | "success")
                        || !matches!(*name, "parsed" | "decoded")
                        || body.is_some()
                    {
                        return None;
                    }
                    let arg = arg.concat();
                    target("lua", &arg)?;
                    pending = Some((*flag, *name, expression("lua", &arg)?));
                    b.open(0)?;
                    break;
                }
                let i = t.iter().position(|x| matches!(*x, "else" | "end"));
                let (action, tail) = i.map_or((text, ""), |n| {
                    text.split_at(t[n].as_ptr() as usize - text.as_ptr() as usize)
                });
                let action = action.trim();
                if let Some((name, input)) = body.take() {
                    let (lhs, rhs) = action.split_once('=')?;
                    if rhs.trim() != name {
                        return None;
                    }
                    let (root, key) = target("lua", lhs.trim())?;
                    b.push(S::Put(
                        root.into(),
                        key.into(),
                        E::Call("__guard_parse".into(), None, vec![input]),
                    ))?;
                    // Keep the line of tryParseJson, not the write inside if.
                    let last = b.lines.len() - 1;
                    b.lines[last] = b.lines[last - 1];
                } else {
                    b.action("lua", action)?
                }
                if tail.is_empty() {
                    break;
                }
                if let Some(next) = tail.strip_prefix("else") {
                    b.catch()?;
                    text = next.trim_start()
                } else {
                    if b.stack.last()?.handler.is_none() {
                        b.catch()?
                    }
                    b.close()?;
                    text = tail.strip_prefix("end")?.trim_start();
                }
            }
        }
    }
    (pending.is_none() && body.is_none()).then_some(())
}

pub(super) fn parse(
    lang: &str,
    src: &str,
    original: &str,
    lines: &mut Vec<usize>,
) -> Option<Vec<S>> {
    let mut b = Builder::default();
    match lang {
        "php" => b.php(src, original)?,
        "lua" => lua(&mut b, src, original)?,
        "python" | "ruby" => {
            for line in src.lines() {
                let line = line.trim_end();
                if line.is_empty() {
                    continue;
                }
                b.position(src, original, line.trim_start())?;
                if lang == "python" {
                    b.python(line)?
                } else {
                    for s in split(line, ";")? {
                        match s {
                            "begin" => b.open(0)?,
                            "rescue JSON::ParserError" => b.catch_json()?,
                            "rescue" | "rescue StandardError" => b.catch()?,
                            "end" => b.close()?,
                            _ => b.action(lang, s)?,
                        }
                    }
                }
            }
        }
        _ => return None,
    }
    if !b.stack.is_empty() || !matches!(b.steps.last(), Some(S::Return(_))) {
        return None;
    }
    *lines = b.lines;
    Some(b.steps)
}

#[cfg(test)]
mod tests {
    use super::super::compile;
    use super::*;
    use serde_json::{json, Value};
    fn lower(lang: &str, code: &str) -> Option<(Vec<S>, Vec<usize>)> {
        let src = crate::multiline::normalize(lang, code);
        let mut lines = vec![];
        let ops = parse(lang, &src, code, &mut lines)?;
        assert_eq!(ops.len(), lines.len());
        Some((ops, lines))
    }
    #[test]
    fn order_guard_executes_both_paths() {
        for (lang, source) in [
            (
                "python",
                r#"try:
    item['price'] = item['price'] + 1
    item['unit_id'] = json.loads(item['unit_id'], parse_float=Decimal)
    item['amount'] = item['amount'] + 2
except Exception:
    item['quantity'] = 0
return item"#,
            ),
            (
                "ruby",
                r#"begin
  item['price'] = item['price'] + 1
  item['unit_id'] = JSON.parse(item['unit_id'], decimal_class: ToolboxDecimal)
  item['amount'] = item['amount'] + 2
rescue StandardError
  item['quantity'] = 0
end
return item"#,
            ),
            (
                "php",
                r#"try {
  $item->price = $item->price + 1;
  $item->unit_id = json_decode_exact($item->unit_id);
  $item->amount = $item->amount + 2;
} catch (Throwable $e) {
  $item->quantity = 0;
}
return $item;"#,
            ),
            (
                "lua",
                r#"item.price = item.price + 1
local ok, parsed = tryParseJson(item.unit_id)
if ok then
  item.unit_id = parsed
  item.amount = item.amount + 2
else
  item.quantity = 0
end
return item"#,
            ),
        ] {
            let program = compile(lang, source, "UTC", false)
                .unwrap_or_else(|| panic!("failed to compile {lang}"));
            for (input, expected) in [
                (
                    "124",
                    json!({"price":24,"amount":102,"quantity":5,"unit_id":124}),
                ),
                (
                    "no",
                    json!({"price":24,"amount":100,"quantity":0,"unit_id":"no"}),
                ),
            ] {
                let raw = json!({"price":23,"amount":100,"quantity":5,"unit_id":input}).to_string();
                let result = program
                    .result(&raw, None, 0, 1)
                    .unwrap_or_else(|| panic!("unexpected replay {lang} {raw}"));
                assert_eq!(
                    serde_json::from_str::<Value>(&result).unwrap(),
                    expected,
                    "{lang}"
                );
            }
        }
    }
    #[test]
    fn guard_offsets_and_source_lines() {
        for (lang,code) in [
            ("python","try:\n    item['x']=1\n    item['n']=json.loads(item['n'],parse_float=Decimal)\n    item['y']=2\nexcept Exception:\n    item['err']=1\nreturn item"),
            ("ruby","begin\n  item['x']=1\n  item['n']=JSON.parse(item['n'],decimal_class: ToolboxDecimal)\n  item['y']=2\nrescue StandardError\n  item['err']=1\nend\nreturn item"),
            ("php","try {\n  $item->x=1;\n  $item->n=json_decode_exact($item->n);\n  $item->y=2;\n} catch (Throwable $e) {\n  $item->err=1;\n}\nreturn $item;"),
        ] {
            let (s,lines)=lower(lang,code).unwrap_or_else(||panic!("{lang}"));
            assert!(matches!(&s[..],[S::Try(4),S::Put(..),S::Put(_,_,E::Call(n,..)),S::Put(..),S::Catch(6),S::Put(..),S::EndTry,S::Return(..)] if n=="__guard_parse"),"{lang}");
            assert_eq!(lines[2],3,"{lang}");
            assert_eq!(lines[5],6,"{lang}");
        }
        let lua="item.x = 1\nlocal ok, parsed = tryParseJson(item.n)\nif ok then\n item.n=parsed\n item.y=2\nelse\n item.err=1\nend\nreturn item";
        let (s, lines) = lower("lua", lua).unwrap();
        assert!(
            matches!(&s[..],[S::Put(..), S::Try(4), S::Put(_,_,E::Call(n,..)), S::Put(..), S::Catch(6), S::Put(..), S::EndTry, S::Return(..)] if n=="__guard_parse")
        );
        assert_eq!(lines[2], 2);
    }
    #[test]
    fn nested_boundaries() {
        for (lang,code) in [
            ("python","try:\n    try:\n        item['x']=1\n    except:\n        pass\nexcept Exception:\n    item['y']=1\nreturn item"),
            ("ruby","begin\n begin\n  item['x']=1\n rescue\n end\nrescue\n item['y']=1\nend\nreturn item"),
            ("php","try{try{$item->x=1;}catch(Throwable $e){}}catch(Throwable $e){$item->y=1;}return $item;"),
        ]{
            let (s,_)=lower(lang,code).unwrap_or_else(||panic!("{lang}"));
            assert!(matches!(&s[..],[S::Try(5),S::Try(3),S::Put(..),S::Catch(4),S::EndTry,S::Catch(7),S::Put(..),S::EndTry,S::Return(..)]));
        }
    }
    #[test]
    fn nested_recovery_and_field_omission() {
        for (lang,code) in [
            ("python","try:\n    try:\n        item['a'] = json.loads(item['a'])\n    except Exception:\n        item['b'] = json.loads(item['b'])\nexcept Exception:\n    item.pop('b', None)\nreturn item"),
            ("ruby","begin\n begin\n  item['a']=JSON.parse(item['a'])\n rescue\n  item['b']=JSON.parse(item['b'])\n end\nrescue\n item.delete('b')\nend\nreturn item"),
            ("php","try{try{$item->a=json_decode_exact($item->a);}catch(Throwable $e){$item->b=json_decode_exact($item->b);}}catch(Throwable $e){unset($item->b);}return $item;"),
            ("lua","local ok, parsed = tryParseJson(item.a)\nif ok then item.a = parsed else\n local ok, parsed = tryParseJson(item.b)\n if ok then item.b = parsed else item.b = nil end\nend\nreturn item"),
        ] {
            let program=compile(lang,code,"UTC",false).unwrap_or_else(||panic!("failed to compile {lang}"));
            for (a,b,expected) in [
                ("123","bad",json!({"a":123,"b":"bad"})),
                ("bad","123",json!({"a":"bad","b":123})),
                ("bad","bad",json!({"a":"bad"})),
            ]{
                let input=json!({"a":a,"b":b}).to_string();
                let actual=program.result(&input,None,0,1).unwrap_or_else(||panic!("unexpected replay {lang} {input}"));
                assert_eq!(serde_json::from_str::<Value>(&actual).unwrap(),expected,"{lang}");
            }
        }
    }
    #[test]
    fn unsupported_catches_stay_in_sandbox() {
        for (lang,code) in [
            ("python","try:\n    item['n']=1\nexcept ValueError:\n    pass\nreturn item"),
            ("python","try:\n    item['n']=1\nexcept Exception:\n    pass\n  item['x']=1\nreturn item"),
            ("ruby","begin\n item['n']=1\nrescue ArgumentError\nend\nreturn item"),
            ("php","try{$item->n=1;}catch(Exception $e){}return $item;"),
            ("lua","local ok, parsed=tryParseJson(item.x)\nif not ok then item.n=parsed end\nreturn item"),
        ]{assert!(lower(lang,code).is_none(),"{lang}")}
    }
}
