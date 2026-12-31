//! Statement boundaries for the straight-line JS/TS IR. Retain the original
//! byte offsets through comment removal. Braces and semicolons in literals
//! never split a statement. Unsupported control flow is left to QuickJS.
use super::{exceeded, expression, local, mark, tokens, E, S};
use std::borrow::Cow;

pub(super) fn literal_end(src: &str, i: usize) -> Option<usize> {
    let b = src.as_bytes();
    let quote = b[i];
    let mut j = i + 1;
    let mut class = false;
    while j < b.len() {
        match b[j] {
            b'\n' | b'\r' => return None,
            b'\\' => j += 1,
            b'[' if quote == b'/' => class = true,
            b']' if quote == b'/' => class = false,
            c if c == quote && !class => return Some(j + 1),
            _ => {}
        }
        j += 1;
    }
    None
}

fn literal(src: &[u8], i: usize) -> bool {
    match src[i] {
        b'\'' | b'"' | b'`' => true,
        b'/' => {
            // Look through already masked comments before a regex.
            let prev = src[..i].trim_ascii_end();
            matches!(prev.last(), Some(b'(' | b',' | b'=' | b'[' | b':' | b'?'))
                || prev.trim_ascii_start() == b"return"
        }
        _ => false,
    }
}

pub(super) fn comments(src: &str) -> Option<Cow<'_, str>> {
    if !src.contains("//") && !src.contains("/*") {
        return Some(Cow::Borrowed(src));
    }
    let mut bytes = src.as_bytes().to_vec();
    let mut i = 0;
    while i < bytes.len() {
        let tail = &bytes[i..];
        let end = if tail.starts_with(b"//") {
            i + tail
                .iter()
                .position(|b| matches!(b, b'\n' | b'\r'))
                .unwrap_or(tail.len())
        } else if tail.starts_with(b"/*") {
            i + 4 + tail[2..].windows(2).position(|x| x == b"*/")?
        } else {
            i = if literal(&bytes, i) {
                literal_end(src, i)?
            } else {
                i + 1
            };
            continue;
        };
        for b in &mut bytes[i..end] {
            if !matches!(*b, b'\r' | b'\n') {
                *b = b' ';
            }
        }
        i = end;
    }
    Some(Cow::Owned(String::from_utf8(bytes).ok()?))
}

fn continues(before: &str, after: &str) -> bool {
    if before == "return" || after.starts_with("++") || after.starts_with("--") {
        return false;
    }
    matches!(before, "const" | "let")
        || before.ends_with([
            '=', '+', '-', '*', '/', '%', '.', ':', '?', '|', '&', '!', '<', '>',
        ])
        || before.split_ascii_whitespace().next_back() == Some("typeof")
        || after.starts_with([
            '.', '?', ':', '(', '[', '=', '+', '-', '*', '/', '%', '<', '>',
        ])
        || after.starts_with("!==")
        || after.starts_with("&&")
        || after.starts_with("||")
}

// Take a parenthesized condition, a block or a single statement. Joining
// only unambiguous continuation lines preserves JS return-newline semantics.
fn piece<'a>(src: &mut &'a str, close: Option<u8>) -> Option<&'a str> {
    let start = *src;
    let bytes = start.as_bytes();
    let mut stack = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if literal(bytes, i) {
            i = literal_end(start, i)?;
            continue;
        }
        if matches!(b, b'\n' | b'\r') {
            // Keep source offsets intact and scan blank/comment-only lines once.
            let after = start[i + 1..].trim_start();
            if after.starts_with("=>") {
                return None;
            }
            if close.is_none() && stack.is_empty() && !continues(start[..i].trim_end(), after) {
                *src = after;
                return Some(start[..i].trim());
            }
            i = start.len() - after.len();
            continue;
        }
        if stack.is_empty() && b == close.unwrap_or(b';') {
            *src = &start[i + 1..];
            return Some(start[..i].trim());
        }
        match b {
            b'(' => stack.push(b')'),
            b'[' => stack.push(b']'),
            b'{' => stack.push(b'}'),
            b')' | b']' | b'}' if stack.pop()? != b => return None,
            _ => {}
        }
        i += 1;
    }
    *src = "";
    (close.is_none() && stack.is_empty()).then_some(start.trim())
}

fn field(root: &str, key: &str) -> E {
    E::Get(Box::new(E::Var(root.into())), Box::new(E::text(key)))
}

// ECMAScript postfix updates disallow line terminators between the
// identifier and ++, including those retained inside a masked comment.
fn increment_target(s: &str) -> Option<&str> {
    let name = s.strip_suffix("++")?.trim_end_matches([' ', '\t']);
    local(name).then_some(name)
}

fn simple(lang: &str, s: &str) -> Option<S> {
    if let Some(body) = s
        .strip_prefix("return")
        .filter(|s| s.starts_with([' ', '\t', '(', '{', '[', '"', '\'', '`']))
    {
        return Some(S::Return(expression(lang, body.trim())?));
    }
    if let Some(path) = s
        .strip_prefix("delete")
        .filter(|v| v.starts_with(char::is_whitespace))
    {
        let path = tokens(path.trim())?;
        let (root, key) = match path.as_slice() {
            [root, ".", key] => (*root, *key),
            [root, "[", key, "]"] if key.starts_with(['\'', '"']) => {
                (*root, &key[1..key.len() - 1])
            }
            _ => return None,
        };
        if !matches!(root, "item" | "value") {
            return None;
        }
        return Some(S::Delete(
            root.into(),
            super::super::super::field_edits::safe(key)?.into(),
        ));
    }
    if let Some(msg) = s
        .strip_prefix("throw")
        .filter(|v| v.starts_with([' ', '\t']))
    {
        let t = tokens(msg.trim())?;
        let literal = |value: &str| {
            value.starts_with(['\'', '"'])
                || matches!(value, "null" | "true" | "false")
                || value.parse::<i64>().is_ok()
        };
        return match t.as_slice() {
            [v] if literal(v) => Some(S::Throw),
            ["new", "Error" | "TypeError" | "RangeError", "(", v, ")"] if literal(v) => {
                Some(S::Throw)
            }
            ["new", "Error" | "TypeError" | "RangeError", "(", ")"] => Some(S::Throw),
            _ => None,
        };
    }
    if let Some(name) = increment_target(s) {
        return Some(S::Set(
            name.into(),
            E::Call("@increment".into(), None, vec![E::Var(name.into())]),
        ));
    }
    if !s.contains('=') {
        let call = expression(lang, s)?;
        return matches!(&call,E::Call(name,None,_) if matches!(name.as_str(),"JSON.parse"|"BigInt"|"decimal"|"new Decimal")).then_some(S::Evaluate(call));
    }
    let (left, right) = s.split_once('=')?;
    let rhs = expression(lang, right.trim())?;
    let (lhs, op) = ["**", "??", "&&", "||", "+", "-", "*", "/", "%"]
        .into_iter()
        .find_map(|op| left.strip_suffix(op).map(|lhs| (lhs.trim(), Some(op))))
        .unwrap_or((left.trim(), None));
    if let Some((kind @ ("let" | "const"), key)) = lhs.split_once([' ', '\t', '\r', '\n']) {
        let key = key.trim();
        if !local(key) || op.is_some() {
            return None;
        }
        return Some(S::Bind(key.into(), rhs, kind == "let"));
    }
    let combine = |old: E| match op {
        Some(op) => E::Binary(op.into(), Box::new(old), Box::new(rhs)),
        None => rhs,
    };
    if local(lhs) {
        return Some(S::Set(lhs.into(), combine(E::Var(lhs.into()))));
    }
    let path = tokens(lhs)?;
    let (root, key) = match path.as_slice() {
        [root, ".", key] => (*root, *key),
        [root, "[", key, "]"] if key.starts_with(['\'', '"']) => (*root, &key[1..key.len() - 1]),
        _ => return None,
    };
    if !matches!(root, "item" | "value") {
        return None;
    }
    let key = super::super::super::field_edits::safe(key)?;
    Some(S::Put(root.into(), key.into(), combine(field(root, key))))
}

struct Parser<'a> {
    lang: &'a str,
    source: &'a str,
    count: usize,
    _lines: &'a mut Vec<usize>,
}
impl Parser<'_> {
    fn charge(&mut self) -> Option<()> {
        self.count += 1;
        if self.count > 128 {
            return exceeded(128);
        }
        Some(())
    }
    fn one(&mut self, code: &mut &str) -> Option<S> {
        mark(self.source, code);
        #[cfg(any(target_arch = "wasm32", test))]
        self._lines
            .push(super::FAILURE_LINE.with(|line| line.get()));
        self.charge()?;
        simple(self.lang, piece(code, None)?)
    }
    fn branch(&mut self, code: &mut &str, block: bool) -> Option<Vec<S>> {
        *code = code.trim_start();
        if let Some(rest) = code.strip_prefix('{') {
            *code = rest;
            let mut body = piece(code, Some(b'}'))?;
            let mut steps = vec![];
            while !body.trim_start().is_empty() {
                body = body.trim_start();
                if let Some(rest) = body.strip_prefix(';') {
                    body = rest;
                    continue;
                }
                steps.push(self.one(&mut body)?);
            }
            Some(steps)
        } else if !block {
            Some(vec![self.one(code)?])
        } else {
            None
        }
    }
    // A switch with return-only arms is a single evaluation followed by
    // ordered strict comparisons. Fallthrough and break stay in QuickJS.
    fn switch(&mut self, code: &mut &str, steps: &mut Vec<S>) -> Option<()> {
        let selector = expression(self.lang, piece(code, Some(b')'))?)?;
        *code = code.trim_start().strip_prefix('{')?;
        let mut arms = piece(code, Some(b'}'))?;
        let temp = format!("@switch{}", steps.len());
        self.charge()?;
        steps.push(S::Bind(temp.clone(), selector, false));
        #[cfg(any(target_arch = "wasm32", test))]
        self._lines
            .push(super::FAILURE_LINE.with(|line| line.get()));
        while !arms.trim_start().is_empty() {
            arms = arms.trim_start();
            if let Some(rest) = arms.strip_prefix("default") {
                arms = rest.trim_start().strip_prefix(':')?.trim_start();
                let s = self.one(&mut arms)?;
                if !arms.trim().is_empty() || !matches!(s, S::Return(_)) {
                    return None;
                }
                steps.push(s);
                return Some(());
            }
            arms = arms
                .strip_prefix("case")?
                .strip_prefix(char::is_whitespace)?
                .trim_start();
            let key = expression(self.lang, piece(&mut arms, Some(b':'))?)?;
            if !matches!(key, E::Literal(_) | E::Big(_)) {
                return None;
            }
            arms = arms.trim_start();
            let S::Return(result) = self.one(&mut arms)? else {
                return None;
            };
            let condition = E::Binary("===".into(), Box::new(E::Var(temp.clone())), Box::new(key));
            steps.push(S::Early(condition, result));
        }
        Some(())
    }

    // Only a single local accumulator may change. The binding lives solely
    // inside the callback and we never publish partial state to a catch.
    fn fold_loop(&mut self, code: &mut &str, steps: &mut Vec<S>) -> Option<()> {
        let header = piece(code, Some(b')'))?;
        let (var, seq, indexed) = if header.contains(';') {
            // Only the canonical 0..length loop over a fixed root array
            // or one of its direct fields can share for-of traversal.
            let mut clauses = header.split(';');
            let init = tokens(clauses.next()?)?;
            let ["let", var, "=", "0"] = init.as_slice() else {
                return None;
            };
            let (counter, end) = clauses.next()?.split_once('<')?;
            let next = clauses.next()?.trim();
            if clauses.next().is_some() || counter.trim() != *var || increment_target(next)? != *var
            {
                return None;
            }
            let seq = expression(self.lang, end.trim().strip_suffix(".length")?.trim())?;
            if !static_array(&seq) {
                return None;
            }
            (*var, seq, true)
        } else {
            let (kind, rest) = header.split_once(char::is_whitespace)?;
            if !matches!(kind, "const" | "let") {
                return None;
            }
            let (var, rest) = rest.trim_start().split_once(char::is_whitespace)?;
            let source = rest
                .trim_start()
                .strip_prefix("of")?
                .strip_prefix(char::is_whitespace)?
                .trim_start();
            // A same-named binding is not visible on the right of "of".
            if source
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|v| v == var)
            {
                return None;
            }
            (var, expression(self.lang, source)?, false)
        };
        if !unbound(var, steps) {
            return None;
        }
        let mut body = self.branch(code, false)?;
        if body.len() != 1 {
            return None;
        }
        let S::Set(acc, mut update) = body.pop()? else {
            return None;
        };
        if acc == var {
            return None;
        }
        let params = if indexed {
            replace_index(&mut update, &seq, var);
            vec![acc.clone(), "@element".into(), var.into()]
        } else {
            vec![acc.clone(), var.into()]
        };
        let lambda = E::Lambda(params, Box::new(update));
        steps.push(S::Set(
            acc.clone(),
            E::Call(
                "@for_of".into(),
                Some(Box::new(seq)),
                vec![lambda, E::Var(acc)],
            ),
        ));
        Some(())
    }
    fn conditional(&mut self, code: &mut &str, steps: &mut Vec<S>) -> Option<()> {
        let condition = expression(self.lang, piece(code, Some(b')'))?)?;
        let mut yes = self.branch(code, false)?;
        let no = if let Some(rest) = code
            .trim_start()
            .strip_prefix("else")
            .filter(|s| s.starts_with([' ', '\n', '\r', '\t', '{']))
        {
            *code = rest;
            self.branch(code, false)?
        } else {
            vec![]
        };
        if matches!(yes.as_slice(), [S::Throw]) && no.is_empty() {
            steps.push(S::ThrowIf(condition));
            return Some(());
        }
        if matches!(yes.as_slice(), [S::Return(_)]) {
            let S::Return(value) = yes.pop()? else {
                return None;
            };
            steps.push(S::Early(condition, value));
            if !no.iter().all(|s| matches!(s, S::Put(..) | S::Set(..)))
                && !matches!(no.as_slice(), [S::Return(_)])
            {
                return None;
            }
            steps.extend(no);
            return Some(());
        }
        // Capture the condition once even if an earlier write changes it.
        // A skipped write reads its old value. Missing values cause replay
        // instead of accidentally adding a new property or emitting null.
        let guard = format!("@guard{}", steps.len());
        steps.push(S::Bind(
            guard.clone(),
            E::Unary("!".into(), Box::new(condition)),
            false,
        ));
        for (branch, positive) in [(yes, true), (no, false)] {
            for step in branch {
                let choose = |new: E, old: E| {
                    let (a, b) = if positive { (old, new) } else { (new, old) };
                    E::If(Box::new(E::Var(guard.clone())), Box::new(a), Box::new(b))
                };
                steps.push(match step {
                    S::Put(root, key, val) => {
                        let old = field(&root, &key);
                        S::Put(root, key, choose(val, old))
                    }
                    S::Set(name, val) => {
                        let old = E::Var(name.clone());
                        S::Set(name, choose(val, old))
                    }
                    _ => return None,
                });
            }
        }
        Some(())
    }
}

// QuickJS runs strict code in a fresh context. Exclude wrapper bindings,
// injected helpers and built-ins before folding a caught ReferenceError.
fn static_array(e: &E) -> bool {
    match e {
        E::Var(name) => matches!(name.as_str(), "item" | "value"),
        E::Get(root, key) => {
            matches!(root.as_ref(), E::Var(_))
                && static_array(root)
                && matches!(key.as_ref(), E::Literal(_))
        }
        _ => false,
    }
}
fn same_array(a: &E, b: &E) -> bool {
    match (a, b) {
        (E::Var(x), E::Var(y)) | (E::Literal(x), E::Literal(y)) => x == y,
        (E::Get(x, k), E::Get(y, l)) => same_array(x, y) && same_array(k, l),
        _ => false,
    }
}
fn replace_index(e: &mut E, seq: &E, var: &str) {
    if matches!(e,E::Get(x,k) if same_array(x,seq) && matches!(k.as_ref(),E::Var(i) if i==var)) {
        *e = E::Var("@element".into());
    } else {
        super::super::opt::visit(e, &mut |inner| replace_index(inner, seq, var));
    }
}
fn unbound(name: &str, steps: &[S]) -> bool {
    const EXTERNAL: &str = "data transform change arguments console parseJson stringifyJson json
        losslessJson lossless isNaN isFinite decodeURI decodeURIComponent encodeURI
        encodeURIComponent escape unescape";
    local(name)
        && !super::super::parse_field::reserved(name)
        && name.starts_with(|c: char| c.is_ascii_lowercase())
        && !EXTERNAL.split_ascii_whitespace().any(|s| s == name)
        && !steps
            .iter()
            .any(|s| matches!(s, S::Bind(key, ..) if key == name))
}

pub(super) fn parse(lang: &str, source: &str, _lines: &mut Vec<usize>) -> Option<Vec<S>> {
    let mut p = Parser {
        lang,
        source,
        count: 0,
        _lines,
    };
    let mut steps = vec![];
    block(&mut p, source, &mut steps, 0)?;
    matches!(steps.last(), Some(S::Return(_) | S::EndTry)).then_some(steps)
}

// All targets are absolute within a single forward-only instruction stream.
// Catch bindings cannot escape or shadow variables in an accelerated handler.
fn block(p: &mut Parser<'_>, mut code: &str, steps: &mut Vec<S>, depth: usize) -> Option<()> {
    if depth > 16 {
        return None;
    }
    let first = steps.len();
    while !code.trim_start().is_empty() {
        code = code.trim_start();
        if let Some(rest) = code.strip_prefix(';') {
            code = rest;
            continue;
        }
        mark(p.source, code);
        if steps.len() > first && matches!(steps.last(), Some(S::Return(_))) {
            return None;
        }
        if let Some(rest) = code
            .strip_prefix("switch")
            .and_then(|s| s.trim_start().strip_prefix('('))
        {
            code = rest;
            p.switch(&mut code, steps)?;
        } else if let Some(rest) = code
            .strip_prefix("for")
            .and_then(|s| s.trim_start().strip_prefix('('))
        {
            if depth != 0 {
                return None;
            }
            code = rest;
            p.fold_loop(&mut code, steps)?;
        } else if let Some(rest) = code
            .strip_prefix("if")
            .and_then(|s| s.trim_start().strip_prefix('('))
        {
            code = rest;
            p.charge()?;
            #[cfg(any(target_arch = "wasm32", test))]
            let (pos, line) = (steps.len(), super::FAILURE_LINE.with(|line| line.get()));
            p.conditional(&mut code, steps)?;
            #[cfg(any(target_arch = "wasm32", test))]
            if matches!(steps.get(pos), Some(S::Bind(..))) {
                p._lines.insert(pos, line);
            } else {
                p._lines[pos] = line;
            }
        } else if let Some(rest) = code
            .strip_prefix("try")
            .and_then(|s| s.trim_start().strip_prefix('{'))
        {
            p.charge()?;
            code = rest;
            let body = piece(&mut code, Some(b'}'))?;
            let start = steps.len();
            steps.push(S::Try(0));
            p._lines.push(0);
            block(p, body, steps, depth + 1)?;
            mark(p.source, code.trim_start());
            code = code.trim_start().strip_prefix("catch")?.trim_start();
            let mut binding = None;
            if let Some(rest) = code.strip_prefix('(') {
                let (name, tail) = rest.split_once(')')?;
                if !local(name.trim()) {
                    return None;
                }
                binding = Some(name.trim());
                code = tail.trim_start();
            }
            code = code.strip_prefix('{')?;
            let handler = piece(&mut code, Some(b'}'))?;
            if binding.is_some_and(|name| {
                handler
                    .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '$')
                    .any(|word| word == name)
            }) {
                return None;
            }
            if handler.is_empty() {
                if let [S::Put(_, _, E::Call(call, None, args))] = &steps[start + 1..] {
                    if let [E::Var(name)] = args.as_slice() {
                        if call == "JSON.parse" && unbound(name, steps) {
                            #[cfg(any(target_arch = "wasm32", test))]
                            super::CAUGHT_NAME.with(|n| *n.borrow_mut() = name.clone());
                            steps.truncate(start);
                            #[cfg(any(target_arch = "wasm32", test))]
                            p._lines.truncate(start);
                            continue;
                        }
                    }
                }
            }
            let catch = steps.len();
            steps[start] = S::Try(catch);
            steps.push(S::Catch(0));
            p._lines.push(0);
            block(p, handler, steps, depth + 1)?;
            steps[catch] = S::Catch(steps.len());
            steps.push(S::EndTry);
            p._lines.push(0);
        } else {
            steps.push(p.one(&mut code)?);
        }
    }
    Some(())
}

#[cfg(test)]
mod multiline_tests {
    use super::super::compile;

    #[test]
    fn comments_before_regex_preserve_escaped_slashes() {
        let src = r"return /* path */ /a\//.test(item.name) // note";
        let clean = super::comments(src).unwrap();
        assert!(clean.contains(r"/a\//.test(item.name)"));
        assert_eq!(clean.len(), src.len());
    }

    #[test]
    fn joins_only_continued_js_expressions() {
        for lang in ["javascript", "typescript"] {
            for (code, expected) in [
                ("return item.n\n? 1 // yes\n\n: 0", "1"),
                (
                    "return item.n\n >\n 1\n && item.n\n !== 4\n ? item.n\n + 2\n : 0",
                    "5",
                ),
                ("return !\nfalse\n || false", "true"),
                (
                    "const\n n\n = item\n ['n']\nitem\n .n\n +=\n n\nreturn item.n",
                    "6",
                ),
                (
                    "return item\n .name\n .trim\n ()\n .toUpperCase()",
                    r#""ABC""#,
                ),
                (
                    "return {\n n: Math.max(\n item.n,\n 4,\n ),\n s: '/* // ; :',\n}",
                    r#"{"n":4,"s":"/* // ; :"}"#,
                ),
                ("return item.n\r\n / 3\r\n * 2", "2"),
            ] {
                let value = compile(lang, code, "UTC", false)
                    .and_then(|p| p.result(r#"{"n":3,"name":" abc "}"#, None, 0, 1));
                assert_eq!(value.as_deref(), Some(expected), "{lang} {code}");
            }
            for code in [
                "return /*\n*/ (item.n)",
                "return\r\n+item.n",
                "item.n\n++item.n\nreturn item",
                "return [1].map(x\n => x)",
                "return 'broken\nstring'",
            ] {
                assert!(compile(lang, code, "UTC", false).is_none(), "{lang} {code}");
            }
        }
    }
}
