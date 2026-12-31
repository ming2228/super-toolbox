// Bounded, non-executing parser. Only the subset with known value semantics
// is lowered. In particular no eval, external calls or user-defined globals.
use super::{Expr as E, Program, Statement as S};
#[path = "ir_guard_dialects.rs"]
mod guard_dialects;
#[path = "ir_js_statements.rs"]
mod js;

// The preview worker probes compilation without running a document.
// Only report a limit if the planner ultimately selects the script engine.
#[cfg(any(target_arch = "wasm32", test))]
thread_local! {
    pub(crate) static CAUGHT_NAME: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
    pub(crate) static FAILURE_LINE: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(crate) static LIMIT_HIT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn mark(_src: &str, _stmt: &str) {
    #[cfg(any(target_arch = "wasm32", test))]
    FAILURE_LINE.with(|line| {
        // A synthesized statement need not belong to the original source.
        // Report no line rather than indexing into unrelated text.
        let prefix = (_stmt.as_ptr() as usize)
            .checked_sub(_src.as_ptr() as usize)
            .filter(|&start| {
                start <= _src.len().saturating_sub(_stmt.len()) && _stmt.len() <= _src.len()
            })
            .and_then(|start| _src.get(..start));
        line.set(prefix.map_or(0, |s| 1 + s.bytes().filter(|&b| b == b'\n').count()));
    });
}

fn exceeded<T>(_limit: usize) -> Option<T> {
    #[cfg(any(target_arch = "wasm32", test))]
    LIMIT_HIT.with(|hit| hit.set(_limit));
    None
}

fn id(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}
fn local(s: &str) -> bool {
    id(s)&&!"item value decimal parseInt parseFloat BigInt index key length true false null undefined typeof Decimal Math JSON Date dayjs Number String Boolean Array Object Set new return if else let const var function this globalThis try catch throw for in delete import export yield await async class super while break continue switch".split_whitespace().any(|k|s==k)
}

fn tokens(s: &str) -> Option<Vec<&str>> {
    tokenize(s, false)
}

fn tokenize(mut s: &str, js_strings: bool) -> Option<Vec<&str>> {
    let mut out = vec![];
    while !s.is_empty() {
        s = s.trim_start_matches([' ', '\t', '\n', '\r']);
        if s.is_empty() {
            break;
        }
        let c = *s.as_bytes().first()?;
        if out.len() >= 192 {
            return exceeded(192);
        }
        let n = if c == b'`' {
            let end = s[1..].find('`')? + 2;
            if s[..end].contains(['\r', '\n']) {
                return None;
            }
            end
        } else if c == b'/'
            && (out.is_empty() || matches!(out.last().copied(), Some("return" | "(" | "," | "=")))
        {
            let mut escape = false;
            let mut end = None;
            for (i, b) in s.bytes().enumerate().skip(1) {
                if !escape && b == b'/' {
                    end = Some(i + 1);
                    break;
                }
                escape = !escape && b == b'\\';
            }
            let pos = end?;
            pos + s[pos..].bytes().take_while(u8::is_ascii_alphabetic).count()
        } else if matches!(c, b'\'' | b'"') {
            let n = js::literal_end(s, 0)?;
            if !js_strings && s[1..n - 1].contains('\\') {
                return None;
            }
            n
        } else if c.is_ascii_alphabetic() || matches!(c, b'_' | b'$') {
            s.bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$'))
                .count()
        } else if c.is_ascii_digit() {
            let mut n = s.bytes().take_while(u8::is_ascii_digit).count();
            if s[n..].starts_with('.') {
                n += 1 + s[n + 1..].bytes().take_while(u8::is_ascii_digit).count()
            } else if s[n..].starts_with('n') {
                n += 1
            }
            n
        } else if c.is_ascii_punctuation() {
            if s.starts_with("++")
                || s.starts_with("--")
                || s.starts_with("//")
                || s.starts_with("/*")
            {
                return None;
            }
            [
                "~=", "===", "!==", "...", "=>", "?.", "??", "==", "!=", "<=", ">=", "&&", "||",
                "->", "**",
            ]
            .into_iter()
            .find(|t| s.starts_with(t))
            .map_or(1, str::len)
        } else {
            return None;
        };
        out.push(&s[..n]);
        s = &s[n..];
    }
    Some(out)
}

struct Parser<'a> {
    t: &'a [&'a str],
    js: bool,
    lang: &'a str,
    depth: usize,
    internal: bool,
}
impl<'a> Parser<'a> {
    fn take(&mut self) -> Option<&'a str> {
        let (x, rest) = self.t.split_first()?;
        self.t = rest;
        Some(x)
    }
    fn eat(&mut self, s: &str) -> bool {
        if self.t.first() == Some(&s) {
            self.t = &self.t[1..];
            true
        } else {
            false
        }
    }
    fn need(&mut self, s: &str) -> Option<()> {
        self.eat(s).then_some(())
    }
    fn list(&mut self, end: &str) -> Option<Vec<E>> {
        let mut list = vec![];
        if !self.eat(end) {
            loop {
                list.push(self.expr(0)?);
                if self.eat(end) {
                    break;
                }
                self.need(",")?;
                if self.js && self.eat(end) {
                    break;
                }
            }
        }
        Some(list)
    }
    fn lambda(&mut self) -> Option<Vec<String>> {
        let mut names = vec![];
        let args = self.eat("(");
        loop {
            let n = self.take()?;
            if !local(n) || names.iter().any(|k| k == n) || names.len() >= 3 {
                return None;
            }
            names.push(n.to_string());
            if !args || self.eat(")") {
                break;
            }
            self.need(",")?;
        }
        self.need("=>")?;
        Some(names)
    }
    fn expr(&mut self, min: u8) -> Option<E> {
        self.depth += 1;
        if self.depth > 24 {
            return None;
        }
        let mut e = self.atom()?;
        let mut chain = 0;
        while let Some(&op) = self.t.first() {
            chain += 1;
            if chain > 24 {
                return None;
            }
            if op == "[" {
                self.take()?;
                let key = self.expr(0)?;
                self.need("]")?;
                if self.lang == "php" && !matches!(&key,E::Literal(k) if k.parse::<usize>().is_ok())
                {
                    return None;
                }
                e = E::Get(Box::new(e), Box::new(key));
                continue;
            }
            if matches!(op, "." | "?." | "->") || self.lang == "lua" && op == ":" {
                if !(self.js
                    || self.lang == "lua" && matches!(op, "." | ":")
                    || self.lang == "php" && op == "->"
                    || self.lang == "ruby" && op == "."
                    || self.lang == "python" && op == ".")
                    || self.js && op == "->"
                {
                    return None;
                }
                self.take()?;
                let k = self.take()?;
                if !id(k) {
                    return None;
                }
                let ruby_predicate = self.lang == "ruby"
                    && matches!(
                        k,
                        "include" | "start_with" | "end_with" | "empty" | "any" | "all" | "none"
                    )
                    && self.eat("?");
                let method = if ruby_predicate {
                    format!("{k}?")
                } else {
                    k.to_string()
                };
                if self.eat("(") {
                    if op == "?." {
                        return None;
                    }
                    let args = self.list(")")?;
                    if let E::Var(name) = &e {
                        if op != ":"
                            && ((self.lang == "lua"
                                && name == "os"
                                && matches!(k, "date" | "difftime"))
                                || matches!(
                                    name.as_str(),
                                    "Math"
                                        | "Number"
                                        | "Array"
                                        | "Object"
                                        | "JSON"
                                        | "Date"
                                        | "dayjs"
                                        | "Decimal"
                                        | "math"
                                        | "string"
                                        | "table"
                                        | "utf8"
                                        | "json"
                                ))
                        {
                            e = E::call(format!("{name}.{k}"), None, args, self.lang)?;
                            continue;
                        }
                    }
                    if self.lang == "lua" && op != ":" {
                        return None;
                    }
                    e = E::call(method, Some(Box::new(e)), args, self.lang)?;
                } else {
                    if self.lang == "ruby" {
                        e = E::call(method, Some(Box::new(e)), vec![], self.lang)?;
                        continue;
                    }
                    if self.lang == "python" || op == ":" {
                        return None;
                    }
                    // Do not turn a nullish optional receiver into a caught
                    // exception. Replay the row to short-circuit the whole chain.
                    if op == "?."
                        && !matches!(&e, E::Var(v) if matches!(v.as_str(), "item" | "value"))
                    {
                        e = E::Unary("@nonnull".into(), Box::new(e));
                    }
                    e = E::Get(Box::new(e), Box::new(E::text(k)));
                }
                continue;
            }
            let prec = if !self.js {
                match (self.lang, op) {
                    ("python", "if") | ("ruby" | "php", "?") => 1,
                    ("python" | "lua", "or") | ("ruby" | "php", "||") => 2,
                    ("python" | "lua", "and") | ("ruby" | "php", "&&") => 3,
                    ("php", "===" | "!==")
                    | ("lua", "~=")
                    | ("ruby" | "python" | "php", "!=")
                    | (_, "==") => 4,
                    ("python", "in") | ("python" | "lua" | "ruby", "<" | ">" | "<=" | ">=") => 4,
                    ("php", "<" | ">" | "<=" | ">=") => 5,
                    (_, "+" | "-") => 7,
                    (_, "*" | "/" | "%") => 8,
                    _ => break,
                }
            } else {
                match op {
                    "?" => 1,
                    "??" => 2,
                    "||" => 3,
                    "&&" => 4,
                    "===" | "!==" => 5,
                    "<" | ">" | "<=" | ">=" => 6,
                    "+" | "-" => 7,
                    "*" | "/" | "%" => 8,
                    "**" => 9,
                    _ => break,
                }
            };
            if prec < min {
                break;
            }
            self.take()?;
            if self.lang == "python" && op == "if" {
                let condition = self.expr(2)?;
                self.need("else")?;
                e = E::If(Box::new(condition), Box::new(e), Box::new(self.expr(1)?));
                continue;
            }
            if !self.js
                && prec >= 4
                && prec <= 5
                && matches!(&e,E::Binary(o,_,_) if matches!(o.as_str(),"<"|">"|"<="|">="|"=="|"!="|"in"|"~="|"==="|"!=="))
            {
                return None;
            }
            let r = self.expr(if op == "?" {
                0
            } else if op == "**" {
                prec
            } else {
                prec + 1
            })?;
            if op == "?" {
                self.need(":")?;
                e = E::If(Box::new(e), Box::new(r), Box::new(self.expr(1)?))
            } else {
                e = E::Binary(op.into(), Box::new(e), Box::new(r))
            }
        }
        self.depth -= 1;
        Some(e)
    }
    // Only lower Set when immediately consumed. It must never escape as
    // an array where the source expected an iterable Set object.
    fn set_array(&mut self) -> Option<E> {
        self.need("new")?;
        self.set_values("@set_array")
    }
    fn set_values(&mut self, operation: &str) -> Option<E> {
        self.need("Set")?;
        self.need("(")?;
        let arg = self.expr(0)?;
        self.need(")")?;
        // A computed array may have lost type or identity information
        // (e.g. [1, 1n]). Only read a path in the original JSON document.
        let mut root = &arg;
        while let E::Get(base, _) = root {
            root = base;
        }
        if !matches!(root, E::Var(v) if matches!(v.as_str(), "item" | "value")) {
            return None;
        }
        Some(E::Call(operation.into(), None, vec![arg]))
    }
    fn atom(&mut self) -> Option<E> {
        if (self.js || self.internal)
            && (self.t.get(1) == Some(&"=>") || self.t.first() == Some(&"("))
        {
            let t = self.t;
            if let Some(args) = self.lambda() {
                if self.t.first() == Some(&"{") {
                    return None;
                }
                return Some(E::Lambda(args, Box::new(self.expr(0)?)));
            }
            self.t = t;
        }
        let x = self.take()?;
        if self.lang == "lua" && x == "#" {
            return E::call("__len".into(), None, vec![self.expr(10)?], self.lang);
        }
        if !self.js
            && (matches!(x, "-")
                || x == "!" && matches!(self.lang, "php" | "ruby")
                || x == "not" && matches!(self.lang, "python" | "lua"))
        {
            let prec = if self.lang == "python" && x == "not" {
                4
            } else {
                10
            };
            return Some(E::Unary(x.into(), Box::new(self.expr(prec)?)));
        }
        if self.js && matches!(x, "!" | "typeof" | "-" | "+") {
            return Some(E::Unary(x.into(), Box::new(self.expr(10)?)));
        }
        if x == "(" {
            let e = self.expr(0)?;
            self.need(")")?;
            return Some(e);
        }
        if self.lang == "lua" && x == "{" {
            let items = self.list("}")?;
            if items.is_empty() {
                return None;
            }
            return Some(E::Array(items));
        }
        if self.js && x == "[" && self.eat("...") {
            let values = self.set_array()?;
            self.eat(",");
            self.need("]")?;
            return Some(values);
        }
        if self.js && x == "Array" && self.t.starts_with(&[".", "from", "(", "new", "Set"]) {
            self.t = &self.t[3..];
            let values = self.set_array()?;
            self.need(")")?;
            return Some(values);
        }
        if x == "[" && self.lang != "lua" {
            return Some(E::Array(self.list("]")?));
        }
        if x == "{" && self.js {
            let mut fields: Vec<(Option<String>, E)> = vec![];
            if !self.eat("}") {
                loop {
                    let key = self.take()?;
                    if key == "..." {
                        fields.push((None, self.expr(0)?))
                    } else {
                        let k = super::super::property(self.lang, key)?;
                        if fields.iter().any(|(name, _)| name.as_deref() == Some(k)) {
                            return None;
                        }
                        let value = if self.eat(":") {
                            self.expr(0)?
                        } else if id(key) {
                            E::Var(key.into())
                        } else {
                            return None;
                        };
                        fields.push((Some(k.to_owned()), value))
                    }
                    if self.eat("}") {
                        break;
                    }
                    self.need(",")?;
                    if self.eat("}") {
                        break;
                    }
                }
            }
            return Some(E::Object(fields));
        }
        if x.starts_with(['\'', '"']) {
            if x.contains(['$', '#']) && !self.js {
                return None;
            }
            if self.js && x.contains('\\') {
                // The shared JSON decoder handles control escapes and UTF-16
                // surrogate pairs. Unsupported JS-only escapes stay in QuickJS.
                let mut literal = String::from("\"");
                let mut chars = x[1..x.len() - 1].chars();
                while let Some(ch) = chars.next() {
                    match ch {
                        '\\' => match chars.next()? {
                            '\'' => literal.push('\''),
                            other => {
                                literal.push('\\');
                                literal.push(other);
                            }
                        },
                        '"' => literal.push_str("\\\""),
                        _ => literal.push(ch),
                    }
                }
                literal.push('"');
                let decoded: String = serde_json::from_str(&literal).ok()?;
                return Some(E::text(&decoded));
            }
            return Some(E::text(&x[1..x.len() - 1]));
        }
        if self.js && x.starts_with('`') {
            let mut parts = vec![];
            let mut text = &x[1..x.len() - 1];
            if text.contains('\\') {
                return None;
            }
            while let Some((prefix, rest)) = text.split_once("${") {
                let (body, tail) = rest.split_once('}')?;
                parts.push(E::text(prefix));
                parts.push(expression(self.lang, body)?);
                text = tail
            }
            parts.push(E::text(text));
            return Some(E::Template(parts));
        }
        if self.js && x.starts_with('/') {
            let (pattern, flags) = x[1..].rsplit_once('/')?;
            return Some(E::Regex(pattern.into(), flags.into()));
        }
        if x.as_bytes().first()?.is_ascii_digit() {
            let raw = x.strip_suffix('n').unwrap_or(x);
            serde_json::from_str::<&serde_json::value::RawValue>(raw).ok()?;
            if raw != x {
                if !self.js {
                    return None;
                }
                return Some(E::Big(raw.into()));
            }
            if !raw.contains('.') && raw.parse::<u64>().ok()? > 9007199254740991 {
                return None;
            }
            // Decimal input tokens are distinct from language float literals.
            if !self.js && raw.contains('.') {
                return None;
            }
            if self.js && raw.contains('.') {
                let n = raw.parse::<f64>().ok()?;
                if !n.is_finite()
                    || n.abs() > super::SAFE
                    || n.to_string() != raw.trim_end_matches('0').trim_end_matches('.')
                {
                    return None;
                }
            }
            return Some(E::Literal(raw.into()));
        }
        if self.lang == "python" && matches!(x, "True" | "False" | "None") {
            return Some(E::Literal(
                match x {
                    "True" => "true",
                    "False" => "false",
                    _ => "null",
                }
                .into(),
            ));
        }
        if self.lang == "ruby" && x == "nil" {
            return Some(E::Literal("null".into()));
        }
        if matches!(x, "true" | "false" | "null")
            && self.lang != "python"
            && !(x == "null" && self.lang == "ruby")
        {
            return Some(E::Literal(x.into()));
        }
        if self.js && x == "new" && self.t.first() == Some(&"Set") {
            let count = self.set_values("@set_size")?;
            self.need(".")?;
            self.need("size")?;
            return Some(count);
        }
        if self.js && x == "new" {
            let name = self.take()?;
            if !matches!(name, "Date" | "Decimal") {
                return None;
            }
            self.need("(")?;
            return E::call(format!("new {name}"), None, self.list(")")?, self.lang);
        }
        if self.eat("(") {
            if self.lang == "php" && x.starts_with('$') {
                return None;
            }
            let mut args = self.list(")")?;
            if let [E::Call(inner, None, sub)] = args.as_mut_slice() {
                if (self.lang, x, inner.as_str()) == ("python", "sorted", "set") {
                    return E::call(
                        "__sorted_unique".into(),
                        None,
                        std::mem::take(sub),
                        self.lang,
                    );
                }
                if (self.lang, x, inner.as_str()) == ("php", "array_values", "array_unique") {
                    return E::call(
                        "__unique_values".into(),
                        None,
                        std::mem::take(sub),
                        self.lang,
                    );
                }
            }
            return E::call(x.into(), None, args, self.lang);
        }
        let name = if self.lang == "php" {
            x.strip_prefix('$')?
        } else {
            x
        };
        if !id(name) {
            return None;
        }
        Some(E::Var(name.into()))
    }
}

fn expression(lang: &str, s: &str) -> Option<E> {
    let t = tokenize(s, matches!(lang, "javascript" | "typescript"))?;
    if t.contains(&"??") && (t.contains(&"||") || t.contains(&"&&")) {
        return None;
    }
    let mut p = Parser {
        t: &t,
        js: matches!(lang, "javascript" | "typescript"),
        lang,
        depth: 0,
        internal: s.contains("__ir_"),
    };
    let e = p.expr(0)?;
    p.t.is_empty().then_some(e)
}

// Only static property names are eligible for writes.
fn target<'a>(lang: &str, lhs: &'a str) -> Option<(&'a str, &'a str)> {
    let (root, key) = match lang {
        "php" | "lua" => {
            let (root, key) = if lang == "php" {
                lhs.strip_prefix('$')?.split_once("->")?
            } else {
                lhs.split_once('.')?
            };
            (root.trim_end(), key.trim_start())
        }
        "ruby" | "python" => {
            let (root, key) = lhs.strip_suffix(']')?.split_once('[')?;
            let key = key.trim();
            let root = if lang == "python" {
                root.trim_end()
            } else {
                root
            };
            let key = key
                .strip_prefix('"')
                .and_then(|k| k.strip_suffix('"'))
                .or_else(|| key.strip_prefix('\'')?.strip_suffix('\''))?;
            (root, key)
        }
        _ => return None,
    };
    if !matches!(root, "item" | "value") {
        return None;
    }
    Some((root, super::super::field_edits::safe(key)?))
}

// Keep newlines as statement boundaries. Ambiguous continuation lines,
// automatic semicolon insertion and unsupported guards stay in the VM.
fn statements(lang: &str, src: &str, original: &str, _lines: &mut Vec<usize>) -> Option<Vec<S>> {
    let mut list = vec![];
    for line in src.lines() {
        // Joined continuations preserve byte offsets, even across UTF-8 comments.
        let offset = line.as_ptr() as usize - src.as_ptr() as usize;
        mark(original, original.get(offset..).unwrap_or_default());
        for stmt in super::super::split(line, ";")? {
            let s = stmt.trim();
            if s.is_empty() {
                continue;
            }
            #[cfg(any(target_arch = "wasm32", test))]
            _lines.push(FAILURE_LINE.with(|line| line.get()));
            if list.len() >= 128 {
                return exceeded(128);
            }
            if matches!(list.last(), Some(S::Return(_))) {
                return None;
            }
            list.push(statement(lang, s)?);
        }
    }
    matches!(list.last(), Some(S::Return(_))).then_some(list)
}

fn statement(lang: &str, s: &str) -> Option<S> {
    if let Some(body) = s
        .strip_prefix("return")
        .filter(|s| s.starts_with([' ', '\t', '(']))
    {
        return Some(S::Return(expression(lang, body.trim())?));
    }
    let (lhs, rhs) = s.split_once('=')?;
    let lhs = lhs.trim();
    if let Some((root, key)) = target(lang, lhs) {
        return Some(S::Put(
            root.into(),
            key.into(),
            expression(lang, rhs.trim())?,
        ));
    }
    let name = match lang {
        "lua" => lhs.strip_prefix("local ")?,
        "php" => lhs.strip_prefix('$')?,
        "python" | "ruby" => lhs,
        _ => return None,
    };
    if !local(name)
        || (lang == "lua" && name == "os")
        || matches!(
            name,
            "sum"
                | "sorted"
                | "min"
                | "max"
                | "set"
                | "len"
                | "int"
                | "float"
                | "str"
                | "abs"
                | "BigDecimal"
                | "time"
                | "list"
                | "dict"
                | "bool"
                | "pow"
                | "round"
                | "range"
        )
    {
        return None;
    }
    Some(S::Bind(name.into(), expression(lang, rhs.trim())?, false))
}

pub(crate) fn compile(lang: &str, src: &str, tz: &str, readonly: bool) -> Option<Program> {
    #[cfg(any(target_arch = "wasm32", test))]
    FAILURE_LINE.with(|line| line.set(0));
    if src.len() > 4096 {
        return exceeded(4096);
    }
    if src.contains("__guard_parse") || src.contains(['\0', '\u{2028}', '\u{2029}']) {
        return None;
    }
    let js = matches!(lang, "javascript" | "typescript");
    // A Lua float such as os.difftime(3, 1) has observable text "2.0".
    // Let Lua preserve this distinction when a script can stringify it.
    if lang == "lua" && src.contains("difftime") && src.contains("tostring") {
        return None;
    }
    if lang == "lua"
        && src.contains("string.gsub")
        && !src.trim_start().starts_with("return string.gsub(")
    {
        return None;
    }
    if !js
        && (src.contains("__ir_")
            || src.contains("__len")
            || src.contains("__sum")
            || src.contains("__unique_values")
            || src.contains("__sorted_unique"))
    {
        return None;
    }
    let original = src;
    let clean = if js {
        js::comments(src)?
    } else {
        crate::multiline::normalize(lang, src)
    };
    let src = clean.as_ref();
    if !js && guard_dialects::candidate(lang, src) {
        let mut lines = vec![];
        let steps = guard_dialects::parse(lang, src, original, &mut lines)?;
        #[cfg(any(target_arch = "wasm32", test))]
        {
            FAILURE_LINE.with(|line| line.set(0));
            crate::sample::source_lines(lines);
        }
        return Program::new(lang, tz, steps, readonly);
    }
    let lower = if js {
        crate::ir_lower::lower(src)
    } else {
        crate::ir_dialects::lower(lang, src)
    };
    if lang == "php"
        && lower.is_none()
        && src
            .trim()
            .lines()
            .any(|s| !s.trim().is_empty() && !s.trim_end().ends_with(';'))
    {
        return None;
    }
    if lang == "python"
        && lower.is_none()
        && src
            .trim()
            .lines()
            .skip(1)
            .any(|s| !s.trim().is_empty() && s.starts_with([' ', '\t']))
    {
        return None;
    }
    let code = lower.as_deref().unwrap_or(src);
    if lang == "php" && !code.trim_end().ends_with(';') {
        return None;
    }
    let mut lines = vec![];
    let steps = if js {
        js::parse(lang, code, &mut lines)
    } else {
        statements(lang, code, original, &mut lines)
    };
    // Lowered helpers may no longer align with the user's source.
    #[cfg(any(target_arch = "wasm32", test))]
    if lower.is_some() || steps.is_some() {
        FAILURE_LINE.with(|line| line.set(0));
    }
    let steps = steps?;
    #[cfg(any(target_arch = "wasm32", test))]
    if lower.is_none() && steps.len() == lines.len() {
        crate::sample::source_lines(lines);
    }
    Program::new(lang, tz, steps, readonly)
}

#[cfg(test)]
mod syntax_tests {
    use super::{compile, FAILURE_LINE};
    fn eval(lang: &str, source: &str, row: &str) -> Option<String> {
        compile(lang, source, "UTC", false)?.result(row, None, 0, 1)
    }
    #[test]
    fn js_strings_and_dynamic_keys() {
        let row =
            r#"{"name":"a\"b\nc\\d~'😀","active":true,"field":"price","price":9007199254740993}"#;
        for lang in ["javascript", "typescript"] {
            for (code, value) in [
                (
                    r#"return typeof item.name === "string" && item.name.includes("a\"b\nc\\d")"#,
                    "true",
                ),
                (r#"return item.name.includes('~\'\uD83D\uDE00')"#, "true"),
                (
                    r#"return item[item.active ? "price" : "name"]"#,
                    "9007199254740993",
                ),
                ("return item[item.field]", "9007199254740993"),
                ("return item[item.absent] ?? 0", "0"),
            ] {
                assert_eq!(eval(lang, code, row).as_deref(), Some(value), "{code}");
            }
            for code in [
                r#"return "\uD800""#,
                r#"return "\xQ0""#,
                r#"return 'unclosed\'"#,
            ] {
                assert!(compile(lang, code, "UTC", false).is_none(), "{code}");
            }
            assert!(eval(
                lang,
                "return item[item.field]",
                r#"{"field":0.0000001,"0.0000001":0,"1e-7":1}"#
            )
            .is_none());
            assert!(eval(
                lang,
                "return item[item.field] ?? 0",
                r#"{"field":"constructor"}"#
            )
            .is_none());
        }
    }

    #[test]
    fn js_set_preserves_scalar_types_and_first_occurrences() {
        let row = r#"{"tags":[true,1,"1",null,1,true,"\u0031",null,false,0,9007199254740993,9007199254740993]}"#;
        for lang in ["javascript", "typescript"] {
            for code in [
                "return [...new Set(item.tags)]",
                "return Array.from(new Set(item.tags))",
            ] {
                assert_eq!(
                    eval(lang, code, row).as_deref(),
                    Some(r#"[true,1,"1",null,false,0,9007199254740993]"#)
                );
                for unsupported in [
                    r#"{"tags":[{},{}]}"#,
                    r#"{"tags":[1.1,1.1]}"#,
                    r#"{"tags":[-0,0]}"#,
                ] {
                    assert!(eval(lang, code, unsupported).is_none());
                }
            }
            assert_eq!(
                eval(lang, "return new Set(item.tags).size", row).as_deref(),
                Some("7")
            );
            for code in [
                "return new Set(item.tags)",
                "return [...new Set([1,1n])]",
                "const Set = item.fake; return [...new Set(item.tags)]",
            ] {
                assert!(compile(lang, code, "UTC", false).is_none(), "{code}");
            }
        }
    }

    #[test]
    fn js_preserves_lines_and_automatic_semicolon_boundaries() {
        for lang in ["javascript", "typescript"] {
            let source = r#"/* 金额转换
              不影响行号 */
                const n=100
                item['price'] /= n // 分转元
                item.amount *= (
                    item.price +
                    1
                )
                item.url = "https://example.test/x;/*y*/"
                return {
                    amount:item.amount,
                    price:item.price,
                    url:item.url,
                }"#;
            assert_eq!(
                eval(lang, source, r#"{"price":1550,"amount":2}"#).as_deref(),
                Some(r#"{"amount":33,"price":15.5,"url":"https://example.test/x;/*y*/"}"#)
            );
            let invalid = "/* first\n second */\nitem.price/=100;\nitem[unknown] = 3;\nreturn item";
            assert!(compile(lang, invalid, "UTC", false).is_none());
            assert_eq!(FAILURE_LINE.with(|x| x.get()), 4);
            for code in [
                "return\n{price:item.price}",
                "item.price / = 2; return item",
                "item['constructor']=0;return item",
                "if (true) { const local=1 } return local",
                "return item.price /* open",
                "item.price/=2; return item // update",
            ] {
                assert!(compile(lang, code, "UTC", true).is_none(), "{code}");
            }
            assert!(
                eval(
                    lang,
                    "return item.price / 100 // 分转元",
                    r#"{"price":150}"#
                )
                .as_deref()
                    == Some("1.5")
            );
        }
    }

    #[test]
    fn js_conditions_capture_the_guard_only_once() {
        let source = "if (item.a > 2) {item.a -= 4; item.b *= 2} else {item.b += 5} return item";
        assert_eq!(
            eval("javascript", source, r#"{"a":4,"b":2}"#).as_deref(),
            Some(r#"{"a":0,"b":4}"#)
        );
        assert_eq!(
            eval("javascript", source, r#"{"a":1,"b":2}"#).as_deref(),
            Some(r#"{"a":1,"b":7}"#)
        );
        assert_eq!(
            eval(
                "javascript",
                "if(item.a>2){return item.a}return 0",
                r#"{"a":4}"#
            )
            .as_deref(),
            Some("4")
        );
        assert_eq!(
            eval(
                "typescript",
                "if(item.a>2){return item.a} else {return 0}",
                r#"{"a":1}"#
            )
            .as_deref(),
            Some("0")
        );
        // Do not introduce a missing property when a skipped assignment
        // cannot be represented by the speculative writer.
        assert!(eval(
            "javascript",
            "if(item.a>2){item.newKey=2} return item",
            r#"{"a":0}"#
        )
        .is_none());
    }

    #[test]
    fn nested_statements_share_the_same_limit() {
        let writes = "item.a+=1;".repeat(127);
        assert!(compile("javascript", &format!("{writes}return item"), "UTC", false).is_some());
        for src in [
            format!("{writes}item.b=1;return item"),
            format!("if (true) {{ {writes} }} return item"),
            format!("try {{ {writes} }} catch {{}} return item"),
            format!("if (false) {{ item.a=2 }} else {{ {writes} }} return item"),
        ] {
            super::LIMIT_HIT.with(|x| x.set(0));
            assert!(compile("javascript", &src, "UTC", false).is_none());
            assert_eq!(super::LIMIT_HIT.with(|x| x.get()), 128);
        }
        let original = String::from("first\nsecond");
        super::mark(&original, "different");
        assert_eq!(FAILURE_LINE.with(|x| x.get()), 0);
    }

    #[test]
    fn dialects_keep_ordered_updates() {
        for (lang, src) in [
            (
                "php",
                "$item->a=$item->a+2; $item->b=$item->a*3; return $item;",
            ),
            (
                "python",
                "item['a']=item['a']+2\nitem['b']=item['a']*3\nreturn item",
            ),
            ("lua", "item.a=item.a+2; item.b=item.a*3; return item"),
            (
                "ruby",
                "item['a']=item['a']+2\nitem['b']=item['a']*3\nreturn item",
            ),
        ] {
            assert_eq!(
                eval(lang, src, r#"{"a":1,"b":2}"#).as_deref(),
                Some(r#"{"a":3,"b":9}"#),
                "{lang}"
            );
            assert!(compile(lang, src, "UTC", true).is_none());
        }
    }
}
