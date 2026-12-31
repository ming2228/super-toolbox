//! Compile pure return expressions and a guarded JSON field rewrite. Input members have already passed
//! Stream's full validation (including nesting limits and duplicate keys).
//! Static projections borrow the requested tokens from one scan of the row.
use crate::{
    aliases,
    expr::{self, Step},
    row,
    stream::MAX_BYTES,
    Expr, Row, Value,
};
use serde_json::value::RawValue;
#[path = "catch_dialects.rs"]
mod catch_dialects;
#[path = "field_edits.rs"]
mod field_edits;
#[path = "ir.rs"]
pub(crate) mod ir;
#[path = "parse_field.rs"]
mod parse_field;
#[path = "serialize.rs"]
mod serialize;
#[path = "serialize_plan.rs"]
mod serialize_plan;
use std::{borrow::Cow, collections::HashMap, io::Write, str::from_utf8};

#[derive(Default)]
struct Selector {
    fields: HashMap<String, usize>,
    indexes: HashMap<usize, usize>,
}

enum Output {
    Guarded(Box<crate::templates::Template>, usize, Option<usize>),
    Token(usize),
    Literal(Vec<u8>),
    Sequence(Vec<Output>),
    Serialize(Box<serialize_plan::Call>, Box<Output>),
    Compute(Expr),
    If(Expr, Box<Output>, Box<Output>),
    Default(usize, Box<Output>),
}

pub struct TransformPlan {
    program: Option<ir::Program>,
    object: bool,
    selectors: Vec<Selector>,
    compute: bool,
    js: bool,
    result: Output,
    serialization: Option<serialize_plan::Assignment>,
    parse_field: Option<(String, parse_field::DecodeCache)>,
    edits: Vec<field_edits::Edit>,
}

fn js_number(mut token: &str) -> &str {
    if token.starts_with(|c: char| c.is_ascii_digit() || c == '-')
        && token.ends_with('0')
        && token.contains('.')
        && !token.contains(['e', 'E'])
    {
        token = token.trim_end_matches('0').trim_end_matches('.');
    }
    if token == "-0" {
        "0"
    } else {
        token
    }
}

impl TransformPlan {
    /// Cumulative IR conversion-cache hits, eligible lookups and whether
    /// straight-line register instructions are enabled for this plan.
    pub fn execution_stats(&self) -> (usize, usize, bool) {
        self.program
            .as_ref()
            .map_or((0, 0, false), ir::Program::execution_stats)
    }

    // A field already extracted for the filter can be emitted without
    // scanning the row twice. Container metadata is not an original token.
    pub(super) fn projected_scalar<'a>(
        &self,
        fields: &'a crate::projection::Projection,
    ) -> Option<&'a str> {
        if self.selectors.len() != 2 || self.rewrites_member() {
            return None;
        }
        match &self.result {
            Output::Token(1) => {}
            Output::Guarded(t, 1, None) if matches!(t.op, crate::templates::Op::Read) => {}
            _ => return None,
        }
        let name = self.selectors[0].fields.keys().next()?;
        let id = fields.field(fields.root()?, name)?;
        let s = fields.original_scalar(id)?;
        Some(if self.js { js_number(s) } else { s })
    }

    pub fn rewrites_member(&self) -> bool {
        self.program.is_some()
            || self.serialization.is_some()
            || self.parse_field.is_some()
            || !self.edits.is_empty()
    }

    pub fn compile(lang: &str, code: &str, object: bool) -> Option<Self> {
        Self::compile_with_zone(lang, code, object, "")
    }
    pub fn compile_with_zone(lang: &str, code: &str, object: bool, tz: &str) -> Option<Self> {
        // A Lua logical expression can yield an operand (including 0),
        // while the older predicate plan only handles boolean results.
        let prefer_ir = lang == "lua"
            && code
                .trim()
                .strip_prefix("return ")
                .and_then(|s| crate::templates::parse(lang, s))
                .is_none()
            && code
                .split_whitespace()
                .any(|word| matches!(word, "and" | "or"));
        let expression = || {
            let program = ir::compile(lang, code, tz, false)?;
            Some(Self {
                program: Some(program),
                object,
                selectors: vec![],
                compute: false,
                js: matches!(lang, "javascript" | "typescript"),
                result: Output::Token(0),
                serialization: None,
                parse_field: None,
                edits: vec![],
            })
        };
        if prefer_ir {
            expression().or_else(|| Self::legacy(lang, code, object))
        } else {
            Self::legacy(lang, code, object).or_else(expression)
        }
    }
    fn legacy(lang: &str, code: &str, object: bool) -> Option<Self> {
        let normalized = crate::multiline::normalize(lang, code);
        let code = normalized.as_ref();
        let mut plan = Self {
            program: None,
            object,
            selectors: vec![Selector::default()],
            compute: false,
            js: matches!(lang, "javascript" | "typescript"),
            result: Output::Token(0),
            serialization: serialize_plan::Assignment::compile(lang, code, object),
            parse_field: None,
            edits: Vec::new(),
        };
        if plan.serialization.is_some() {
            return Some(plan);
        }
        let guarded = if plan.js && code.trim_start().starts_with("try") {
            Some(parse_field::compile(code, object)?)
        } else if !plan.js {
            catch_dialects::compile(lang, code, object)
        } else {
            None
        };
        if let Some((target, source, body)) = guarded {
            if plan.js && target == source && body.is_empty() {
                plan.parse_field = Some((target, Default::default()));
            } else {
                plan.edits.push(field_edits::Edit::parse(
                    lang, target, source, &body, object,
                )?);
            }
            return Some(plan);
        }
        if let Some(edits) = field_edits::compile(lang, code, object) {
            plan.edits = edits;
            return Some(plan);
        }
        let code = aliases::expand(lang, code).ok()?;
        let body = code
            .trim()
            .strip_prefix("return")?
            .trim_start_matches([' ', '\t']);
        if body.starts_with(['\r', '\n']) || body.contains(['\u{2028}', '\u{2029}']) {
            return None;
        }
        let body = match lang {
            "php" => body.strip_suffix(';')?,
            "javascript" | "typescript" => body.strip_suffix(';').unwrap_or(body),
            _ => body,
        };
        plan.result = plan.parse(lang, body, 0)?;
        Some(plan)
    }

    fn insert(&mut self, steps: Vec<Step>) -> usize {
        let mut id = 0;
        for step in steps {
            let next = self.selectors.len();
            let node = &mut self.selectors[id];
            id = *match step {
                Step::Field(k) => node.fields.entry(k).or_insert(next),
                Step::Index(i) => node.indexes.entry(i).or_insert(next),
            };
            if id == next {
                self.selectors.push(Selector::default());
            }
        }
        id
    }

    fn parse(&mut self, lang: &str, source: &str, depth: usize) -> Option<Output> {
        if depth > 24 {
            return None;
        }
        let source = source.trim();
        let js = matches!(lang, "javascript" | "typescript");
        if lang == "lua" && source == "null" {
            return Some(Output::Literal(b"null".to_vec()));
        }
        if let Some((call, inner)) = serialize_plan::Call::parse(lang, source) {
            let arg = self.parse(lang, inner, depth + 1)?;
            if !matches!(arg, Output::Token(_) | Output::Sequence(_)) {
                return None;
            }
            return Some(Output::Serialize(Box::new(call), Box::new(arg)));
        }
        let expression = |s: &str| {
            let end = if lang == "php" { ";" } else { "" };
            expr::parse(lang, &format!("return {}{end}", s.trim())).ok()
        };
        if let Some(mut t) = crate::templates::parse(lang, source) {
            if t.object != self.object {
                return None;
            }
            let first = self.insert(std::mem::take(&mut t.path));
            let other = t.other.take().map(|p| self.insert(p));
            return Some(Output::Guarded(Box::new(t), first, other));
        }
        if let Some(e) = expression(source) {
            return match e.into_path(self.object) {
                Ok(steps) => Some(Output::Token(self.insert(steps))),
                Err(_) if matches!(source, "null" | "None" | "nil") => {
                    Some(Output::Literal(b"null".to_vec()))
                }
                Err(e) => {
                    self.compute = true;
                    Some(Output::Compute(e))
                }
            };
        }
        if js {
            // Normalize optional access only inside a static path. A missing
            // field still falls back (prototype lookup, null vs undefined).
            if (source.starts_with("item?.") || source.starts_with("value?."))
                && !source.contains("??")
                && !source.contains(['\'', '"', ' ', '\n', '\r', '+', '-', '*', '/', ':'])
            {
                let normalized = source.replace("?.[", "[").replace("?.", ".");
                let steps = expression(&normalized)?.into_path(self.object).ok()?;
                return Some(Output::Token(self.insert(steps)));
            }
            let parts = split(source, "?")?;
            if parts.len() >= 3 {
                if let Some((left, right)) = source.split_once("??") {
                    if !right.contains(['?', ':', '|', '&']) && !left.contains(['"', '\'']) {
                        let Output::Token(id) = self.parse(lang, left, depth + 1)? else {
                            return None;
                        };
                        return Some(Output::Default(
                            id,
                            Box::new(self.parse(lang, right, depth + 1)?),
                        ));
                    }
                }
            }
            if let [test, branches] = parts.as_slice() {
                let pair = split(branches, ":")?;
                if let [yes, no] = pair.as_slice() {
                    self.compute = true;
                    return Some(Output::If(
                        expression(test)?,
                        Box::new(self.parse(lang, yes, depth + 1)?),
                        Box::new(self.parse(lang, no, depth + 1)?),
                    ));
                }
                return None;
            }
        }
        if let Some(inner) = source.strip_prefix('(').and_then(|s| s.strip_suffix(')')) {
            return self.parse(lang, inner, depth + 1);
        }
        let lua_array = lang == "lua" && source.starts_with("array{");
        let source = if lua_array { &source[5..] } else { source };
        let curly = source.starts_with('{');
        let inner = if curly {
            source.strip_prefix('{')?.strip_suffix('}')?
        } else {
            source.strip_prefix('[')?.strip_suffix(']')?
        };
        let mut parts = split(inner, ",")?;
        if parts.last()?.is_empty() {
            parts.pop();
        }
        let (object, sep) = match lang {
            "php" if !curly => (parts.first().is_some_and(|s| s.contains("=>")), "=>"),
            "lua" if lua_array => (false, "="),
            "lua" if curly && !parts.is_empty() => (true, "="),
            "ruby" => (curly, "=>"),
            "javascript" | "typescript" | "python" => (curly, ":"),
            _ => return None,
        };
        let mut seen = std::collections::HashSet::new();
        let mut output = Vec::new();
        let mut literal = vec![if object { b'{' } else { b'[' }];
        for part in &parts {
            let value = if object {
                let pair = split(part, sep)?;
                let [key, value] = pair.as_slice() else {
                    return None;
                };
                let key = property(lang, key)?;
                if !seen.insert(key) {
                    return None;
                }
                if (js && *value == "undefined") || (lang == "lua" && *value == "nil") {
                    continue;
                }
                if !output.is_empty() {
                    literal.push(b',');
                }
                serde_json::to_writer(&mut literal, key).ok()?;
                literal.push(b':');
                *value
            } else {
                if !output.is_empty() {
                    literal.push(b',');
                }
                if js && *part == "undefined" {
                    "null"
                } else {
                    part
                }
            };
            output.push(Output::Literal(std::mem::take(&mut literal)));
            output.push(self.parse(lang, value, depth + 1)?);
        }
        literal.push(if object { b'}' } else { b']' });
        output.push(Output::Literal(literal));
        Some(Output::Sequence(output))
    }

    fn select<'a>(&self, id: usize, raw: &'a str, slots: &mut [Option<&'a str>]) -> Option<()> {
        slots[id] = Some(raw);
        let node = &self.selectors[id];
        let object = raw.starts_with('{');
        let mut pending = if object {
            node.fields.len()
        } else if raw.starts_with('[') {
            node.indexes.len()
        } else {
            0
        };
        if pending == 0 {
            return Some(());
        }
        let mut rest = raw.get(1..raw.len().checked_sub(1)?)?.trim();
        let mut i = 0;
        while pending > 0 && !rest.is_empty() {
            let child = if object {
                let (key, after) = member(rest)?;
                rest = after;
                let name: Cow<'_, str> = if key.contains('\\') {
                    Cow::Owned(serde_json::from_str(key).ok()?)
                } else {
                    Cow::Borrowed(&key[1..key.len() - 1])
                };
                node.fields.get(name.as_ref())
            } else {
                node.indexes.get(&i)
            };
            let mut reader = serde_json::Deserializer::from_str(rest).into_iter::<&RawValue>();
            let token = reader.next()?.ok()?.get();
            if let Some(&next) = child {
                self.select(next, token, slots)?;
                pending -= 1;
            }
            i += 1;
            rest = rest[reader.byte_offset()..].trim_start();
            if !rest.is_empty() {
                rest = rest.strip_prefix(',')?.trim_start();
            }
        }
        Some(())
    }

    /// On fallback no part of this member remains in the caller's buffer.
    pub fn apply(&self, member: &[u8], index: usize, length: usize, out: &mut Vec<u8>) -> bool {
        let start = out.len();
        if self.write_member(member, index, length, out).is_none() || out.len() - start > MAX_BYTES
        {
            out.truncate(start);
            return false;
        }
        true
    }

    fn write_member(
        &self,
        bytes: &[u8],
        index: usize,
        length: usize,
        out: &mut Vec<u8>,
    ) -> Option<()> {
        if bytes.len() > MAX_BYTES {
            return None;
        }
        let source = from_utf8(bytes).ok()?.trim();
        let (key, raw) = if self.object {
            let (key, raw) = member(source)?;
            out.extend_from_slice(&source.as_bytes()[..source.len() - raw.len()]);
            (Some(key), raw)
        } else {
            (None, source)
        };
        if raw.is_empty() {
            return None;
        }
        if let Some(plan) = &self.program {
            let key = key.map(serde_json::from_str::<String>).transpose().ok()?;
            return plan.append(raw, key.as_deref(), index, length, out);
        }
        if let Some(plan) = &self.serialization {
            return plan.write(raw, out);
        }
        if let Some((field, cache)) = &self.parse_field {
            return parse_field::rewrite(raw, field, cache, out);
        }
        if !self.edits.is_empty() {
            return field_edits::rewrite(raw, &self.edits, out);
        }
        let mut local = [None; 16];
        let mut heap;
        let slots = if self.selectors.len() <= local.len() {
            &mut local[..]
        } else {
            heap = vec![None; self.selectors.len()];
            &mut heap[..]
        };
        self.select(0, raw, slots)?;
        if self.js {
            for token in slots.iter_mut().flatten() {
                // Match JS JSON output for redundant fractional zeros without
                // a float conversion, even on arbitrary precision numbers.
                *token = js_number(token);
            }
        }
        let (item, key) = if self.compute {
            (
                Some(row::parse(raw).ok()?),
                key.map(serde_json::from_str::<String>).transpose().ok()?,
            )
        } else {
            (None, None)
        };
        let row = item.as_ref().map(|item| Row {
            item,
            projected: false,
            scalar: None,
            key: key.as_deref(),
            index,
            length,
        });
        self.result
            .emit(slots, row.as_ref(), out, out.len() + MAX_BYTES)
    }

    // Header contains count pairs of (original index, byte count) as LE u32.
    // Return a comma-separated body. Zero signals fallback of the whole batch.
    #[cfg(any(target_arch = "wasm32", test))]
    pub(super) fn batch(
        &self,
        input: &[u8],
        count: usize,
        length: usize,
        out: &mut Vec<u8>,
        holes: &mut Vec<u32>,
    ) -> Option<usize> {
        out.clear();
        holes.clear();
        let n = count.checked_mul(8)?;
        let header = input.get(..n)?;
        let mut data = &input[n..];
        for (position, pair) in header.chunks_exact(8).enumerate() {
            let index = u32::from_le_bytes(pair[..4].try_into().ok()?) as usize;
            let size = u32::from_le_bytes(pair[4..].try_into().ok()?) as usize;
            if position != 0 {
                out.push(b',');
            }
            if !self.apply(data.get(..size)?, index, length, out) {
                // apply rolled back the entire member, including its key.
                // Reuse successful projections even when adjacent rows fail.
                holes.extend([position as u32, out.len() as u32]);
            }
            if out.len() > MAX_BYTES * 4 {
                return None;
            }
            data = &data[size..];
        }
        data.is_empty().then_some(out.len())
    }
}

impl Output {
    fn emit(
        &self,
        slots: &[Option<&str>],
        row: Option<&Row<'_>>,
        out: &mut Vec<u8>,
        limit: usize,
    ) -> Option<()> {
        match self {
            Self::Guarded(t, id, other) => {
                if matches!(t.op, crate::templates::Op::Read) {
                    out.extend_from_slice(slots[*id].unwrap_or("null").as_bytes())
                } else {
                    // Keep raw number spelling, notably PHP's ExactDecimal
                    // string cast. Parsing through serde_json normalizes exponents.
                    let mut text = String::new();
                    let mut other_text = String::new();
                    let first = crate::templates::token(slots[*id], &mut text)?;
                    let second = match other {
                        Some(i) => Some(crate::templates::token(slots[*i], &mut other_text)?),
                        None => None,
                    };
                    let mut buffer = String::new();
                    match t.eval(first, second, &mut buffer)? {
                        Value::Bool(b) => write!(&mut *out, "{b}").ok()?,
                        Value::Num(n) => write!(&mut *out, "{n}").ok()?,
                        Value::Exact(n) => out.extend_from_slice(n.as_bytes()),
                        Value::Str(s) => serde_json::to_writer(&mut *out, s).ok()?,
                        Value::Other => out.extend_from_slice(b"null"),
                        Value::Invalid => return None,
                    }
                }
            }
            Self::Token(id) => out.extend_from_slice(slots[*id]?.as_bytes()),
            Self::Serialize(call, arg) => {
                let mut temp = Vec::new();
                let token = if let Self::Token(id) = **arg {
                    slots[id]?
                } else {
                    arg.emit(slots, row, &mut temp, MAX_BYTES)?;
                    from_utf8(&temp).ok()?
                };
                if !call.write(token, out)? {
                    return None;
                }
            }
            Self::Literal(s) => out.extend_from_slice(s),
            Self::Sequence(list) => {
                for part in list {
                    part.emit(slots, row, out, limit)?;
                }
            }
            Self::If(expr, yes, no) => {
                let Value::Bool(value) = expr.eval(row?) else {
                    return None;
                };
                (if value { yes } else { no }).emit(slots, row, out, limit)?;
            }
            Self::Default(id, fallback) => match slots[*id]? {
                "null" => fallback.emit(slots, row, out, limit)?,
                value => out.extend_from_slice(value.as_bytes()),
            },
            Self::Compute(expr) => match expr.eval(row?) {
                Value::Bool(b) => write!(&mut *out, "{b}").ok()?,
                Value::Num(n) if n.is_finite() => write!(&mut *out, "{n}").ok()?,
                Value::Str(s) => serde_json::to_writer(&mut *out, s).ok()?,
                Value::Exact(n) => out.extend_from_slice(n.as_bytes()),
                Value::Invalid => serde_json::to_writer(&mut *out, &expr.concat(row?)?).ok()?,
                _ => return None,
            },
        }
        (out.len() <= limit).then_some(())
    }
}

// Extract the quoted key without decoding it for output.
fn member(s: &str) -> Option<(&str, &str)> {
    let mut escaped = false;
    for (i, b) in s.strip_prefix('"')?.bytes().enumerate() {
        if !escaped && b == b'"' {
            let (key, rest) = s.split_at(i + 2);
            return Some((key, rest.trim_start().strip_prefix(':')?.trim_start()));
        }
        escaped = !escaped && b == b'\\';
    }
    None
}

fn property<'a>(lang: &str, key: &'a str) -> Option<&'a str> {
    let lua_quoted = lang == "lua" && key.starts_with('[');
    let key = if lua_quoted {
        key.strip_prefix('[')?.strip_suffix(']')?.trim()
    } else {
        key
    };
    if lua_quoted && !key.starts_with(['"', '\'']) {
        return None;
    }
    let tokens = expr::lex(key).ok()?;
    if tokens.len() != 1 {
        return None;
    }
    let name = if key.starts_with(['"', '\'']) && (lang != "lua" || lua_quoted) {
        &key[1..key.len() - 1]
    } else if matches!(lang, "javascript" | "typescript" | "lua")
        && key.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        key
    } else {
        return None;
    };
    if lang == "lua" && !lua_quoted && ("and break do else elseif end false for function goto if in local nil not or repeat return then true until while".split_ascii_whitespace().any(|s|s==name) || key.starts_with('[')) { return None; }
    if name == "__proto__" || name.parse::<u32>().is_ok() {
        return None;
    }
    Some(name)
}

// Split only at top level. Reject interpolated strings, comments and escapes
// outside the shared lexer's subset instead of reinterpreting source code.
fn split<'a>(s: &'a str, sep: &str) -> Option<Vec<&'a str>> {
    let mut result = Vec::new();
    let mut stack = Vec::new();
    let mut quote = None;
    let mut start = 0;
    for (i, ch) in s.char_indices() {
        if i < start {
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else if matches!(ch, '\\' | '\n' | '\r') {
                return None;
            }
            continue;
        }
        match ch {
            '"' | '\'' => quote = Some(ch),
            '(' => stack.push(')'),
            '{' => stack.push('}'),
            '[' => stack.push(']'),
            ')' | '}' | ']' => {
                if stack.pop()? != ch {
                    return None;
                }
            }
            _ if stack.is_empty() && s[i..].starts_with(sep) => {
                result.push(s[start..i].trim());
                start = i + sep.len();
            }
            _ => (),
        }
    }
    if quote.is_some() || !stack.is_empty() {
        return None;
    }
    result.push(s[start..].trim());
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn execution_stats_count_only_eligible_runtime_lookups() {
        let plan = TransformPlan::compile("javascript", "return JSON.parse(item.p).length", false)
            .unwrap();
        assert_eq!(plan.execution_stats(), (0, 0, false));
        let mut out = Vec::new();
        for i in 0..3 {
            assert!(plan.apply(br#"{"p":"[1,2]"}"#, i, 3, &mut out));
        }
        assert_eq!(plan.execution_stats(), (2, 3, false));
        for _ in 0..2 {
            assert!(!plan.apply(br#"{"p":"bad"}"#, 0, 1, &mut out));
        }
        assert_eq!(plan.execution_stats(), (2, 5, false));
        let row = format!(r#"{{"p":"[{}]"}}"#, " ".repeat(1024));
        assert!(plan.apply(row.as_bytes(), 0, 1, &mut out));
        assert_eq!(plan.execution_stats(), (2, 5, false));
        let compiled = TransformPlan::compile(
            "javascript",
            "item.quantity+=index; item.amount=item.quantity+2; return [item.id,item.amount]",
            false,
        )
        .unwrap();
        assert_eq!(compiled.execution_stats(), (0, 0, true));
    }

    #[test]
    fn saved_projection_and_batch() {
        let code = "return {\n order_id: item.order_id,\n dish_name: item.dish_name,\n price: item.price,\n quantity: item.quantity,\n amount: item.amount\n}";
        let plan = TransformPlan::compile("javascript", code, false).unwrap();
        assert!(!plan.compute);
        let row = r#"{"ignored":[1,{},null],"price":1.00,"dish_name":"茶","quantity":1,"order_id":9007199254740993,"amount":3e-3}"#;
        let expected = r#"{"order_id":9007199254740993,"dish_name":"茶","price":1,"quantity":1,"amount":3e-3}"#;
        let mut input: Vec<_> = [1, row.len() as u32, 0, row.len() as u32]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect();
        input.extend_from_slice(row.repeat(2).as_bytes());
        let mut out = vec![];
        let body = format!("{expected},{expected}");
        assert_eq!(
            plan.batch(&input, 2, 2, &mut out, &mut Vec::new()),
            Some(body.len())
        );
        assert_eq!(out, body.as_bytes());
        input.pop();
        assert_eq!(plan.batch(&input, 2, 2, &mut out, &mut Vec::new()), None);
    }

    #[test]
    fn static_paths_six_languages() {
        let row = r#"{"\u0061":[{"b":12345678901234567890}],"extra":true}"#;
        for (lang, script) in [
            ("javascript", "return {renamed: item.a[0].b}"),
            ("typescript", "return {renamed: item['a'][0].b};"),
            ("php", "return ['renamed' => $item->a[0]->b];"),
            ("ruby", "return {'renamed' => item['a'][0]['b']}"),
            ("python", "return {'renamed': item['a'][0]['b']}"),
            ("lua", "return {renamed = item.a[1].b}"),
        ] {
            let p = TransformPlan::compile(lang, script, false).unwrap();
            let mut out = vec![];
            assert!(p.apply(row.as_bytes(), 0, 1, &mut out), "{lang}");
            assert_eq!(out, br#"{"renamed":12345678901234567890}"#);
        }
    }

    #[test]
    fn object_keys_and_expressions() {
        let mut out = vec![];
        let p = TransformPlan::compile("javascript","return {old: key, nested: {v: value.n * 2}, data: [typeof value.n, value.name.length, value.n > 0 ? 1 : 0, value.x ?? 3]}",true).unwrap();
        assert!(p.apply(
            r#""文\"件" : {"n":4,"name":"😀","x":null}"#.as_bytes(),
            0,
            1,
            &mut out
        ));
        assert_eq!(
            out,
            r#""文\"件" : {"old":"文\"件","nested":{"v":8},"data":["number",2,1,3]}"#.as_bytes()
        );
        let p = TransformPlan::compile("python", "return [index+1,length,item]", false).unwrap();
        out.clear();
        assert!(p.apply(b"1.000", 2, 5, &mut out));
        assert_eq!(out, b"[3,5,1.000]");
    }

    #[test]
    fn object_prefix_and_fraction() {
        let p = TransformPlan::compile("javascript", "return [key,value];", true).unwrap();
        let mut out = vec![];
        assert!(p.apply(br#""a\u003A" : 1.000"#, 0, 1, &mut out));
        assert_eq!(out, br#""a\u003A" : ["a:",1]"#);
    }

    #[test]
    fn optional_fields_and_concat() {
        let mut out = vec![];
        let p = TransformPlan::compile(
            "javascript",
            r#"return [(item?.n ?? null), item.name + "元"]"#,
            false,
        )
        .unwrap();
        assert!(p.apply(br#"{"n":1,"name":"a"}"#, 0, 1, &mut out));
        assert_eq!(out, r#"[1,"a元"]"#.as_bytes());
    }

    #[test]
    fn no_partial_fallback() {
        for code in [
            "return {a:item.id,a:1}",
            "return\n{a:1}",
            "return item[item.key] = 1",
            "return {__proto__: item}",
            "return new Date()",
            "returnitem",
        ] {
            assert!(
                TransformPlan::compile("javascript", code, false).is_none(),
                "{code}"
            );
        }
        for code in [
            "return {a:item.id,b:item.missing}",
            "return item.id + 2",
            "return item.name * 1",
        ] {
            let p = TransformPlan::compile("javascript", code, false).unwrap();
            let mut out = b"prefix,".to_vec();
            assert!(!p.apply(br#"{"id":9007199254740993,"name":"x"}"#, 0, 1, &mut out));
            assert_eq!(out, b"prefix,");
        }
    }
}
