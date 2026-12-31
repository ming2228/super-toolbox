//! Bounded, side-effect-free subset of six return-expression syntaxes.
//! A missing path, unsupported coercion or unsafe operation requires fallback.
use crate::row::Json;
pub struct Row<'a> {
    pub item: &'a Json,
    pub projected: bool,
    pub scalar: Option<&'a crate::projection::Projection>,
    pub key: Option<&'a str>,
    pub index: usize,
    pub length: usize,
}

#[derive(Debug, PartialEq, Copy, Clone)]
pub enum Value<'a> {
    Num(f64),
    Exact(&'a str),
    Bool(bool),
    Str(&'a str),
    Other,
    Invalid,
}

#[derive(Debug, Copy, Clone)]
enum Op {
    And,
    Or,
    Eq,
    Ne,
    StrictEq,
    StrictNe,
    Lt,
    Le,
    Gt,
    Ge,
    Add,
    Sub,
    Mul,
    Div,
    Rem,
    FloorRem,
    Contains,
    Prefix,
    Suffix,
}
#[derive(Debug)]
pub(crate) enum Step {
    Field(String),
    Index(usize),
}
#[derive(Debug, Copy, Clone)]
enum Test {
    Type,
    Text,
    Array,
    Object,
    Bool,
    Numeric,
    Int,
    Float,
    Null,
}
#[derive(Debug, Copy, Clone)]
enum Unary {
    Not,
    Neg,
    Size,
    Count,
    Strlen,
    Guard(Test),
}
#[derive(Debug)]
enum Node {
    Guarded(Box<crate::templates::Template>),
    Path { object: bool, steps: Vec<Step> },
    Key,
    Index,
    Length,
    Number(f64, bool),
    Boolean(bool),
    String(String),
    Null,
    Unary(Unary, Box<Node>),
    Binary(Op, Box<Node>, Box<Node>),
}
#[derive(Debug)]
pub struct Expr {
    lang: Lang,
    root: Node,
}

impl Expr {
    // Direct paths preserve the original JSON token, including exact numbers.
    // JavaScript's .length may be a computed property, so keep it in eval.
    pub(crate) fn into_path(self, object: bool) -> Result<Vec<Step>, Self> {
        match self.root {
            Node::Path {
                object: root,
                steps,
            } if root == object
                && !(self.lang == Js
                    && matches!(steps.last(), Some(Step::Field(name)) if name == "length")) =>
            {
                Ok(steps)
            }
            _ => Err(self),
        }
    }

    // Avoid language-specific implicit numeric and object coercion.
    pub(crate) fn concat<'a>(&'a self, row: &Row<'a>) -> Option<String> {
        let Node::Binary(Op::Add, left, right) = &self.root else {
            return None;
        };
        if !matches!(self.lang, Js | Python | Ruby) {
            return None;
        }
        match (left.eval(row, self.lang), right.eval(row, self.lang)) {
            (Data::Str(a), Data::Str(b)) => Some(format!("{a}{b}")),
            _ => None,
        }
    }

    pub(crate) fn visit_paths(&self, visit: &mut impl FnMut(&[Step], bool)) {
        fn walk(node: &Node, visit: &mut impl FnMut(&[Step], bool)) {
            match node {
                Node::Path { steps, .. } => visit(steps, true),
                Node::Guarded(t) => {
                    visit(&t.path, true);
                    if let Some(p) = &t.other {
                        visit(p, true);
                    }
                }
                Node::Unary(Unary::Guard(_) | Unary::Size | Unary::Strlen, a) => {
                    if let Node::Path { steps, .. } = a.as_ref() {
                        visit(steps, false);
                    } else {
                        walk(a, visit);
                    }
                }
                Node::Unary(_, a) => walk(a, visit),
                Node::Binary(_, a, b) => {
                    walk(a, visit);
                    walk(b, visit);
                }
                _ => {}
            }
        }
        walk(&self.root, visit);
    }
    pub fn needs_length(&self) -> bool {
        self.root.needs_length()
    }
    pub fn eval_buffer<'a>(&'a self, row: &Row<'a>, buffer: &'a mut String) -> Value<'a> {
        if let Node::Guarded(t) = &self.root {
            if t.object != row.key.is_some() {
                return Value::Invalid;
            }
            let read = |steps: &'a [Step]| Node::lookup(steps, row, self.lang);
            let first = read(&t.path);
            if self.lang == Php
                && matches!(t.op, crate::templates::Op::Stringify)
                && row.scalar.is_none()
                && matches!(first,Data::Raw(n) if n.contains(['e','E']))
            {
                // A decoded row may have already normalized its exponent.
                return Value::Invalid;
            }
            return t
                .eval(first, t.other.as_deref().map(read), buffer)
                .unwrap_or(Value::Invalid);
        }
        self.eval(row)
    }
    pub fn eval<'a>(&'a self, row: &Row<'a>) -> Value<'a> {
        use Data::*;
        match self.root.eval(row, self.lang) {
            Raw(n) => Value::Exact(n),
            Num(x, _) => Value::Num(x),
            Bool(b) => Value::Bool(b),
            Str(s) => Value::Str(s),
            Null | Array(..) | Object(_) => Value::Other,
            TextLength(_) | Invalid => Value::Invalid,
        }
    }
}

// Keep JSON numbers borrowed until an operation actually needs arithmetic.
// The integer flag preserves distinctions required by PHP and Ruby.
#[derive(Clone, Copy)]
pub(crate) enum Data<'a> {
    Raw(&'a str),
    Num(f64, bool),
    Bool(bool),
    Str(&'a str),
    Null,
    TextLength(usize),
    Array(usize, bool),
    Object(usize),
    Invalid,
}
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

// Reject unsafe integers before conversion. Short decimal fractions round-trip
// through f64; longer spellings and exponents require a decimal equality check.
fn checked_number(text: &str) -> Option<(f64, bool)> {
    use crate::number::Decimal;
    if text.len() > 4096 {
        return None;
    }
    if !text.contains(['.', 'e', 'E']) {
        let int = text.parse::<i64>().ok()?;
        return (int.unsigned_abs() <= 9_007_199_254_740_991).then_some((int as f64, true));
    }
    let n = text.parse::<f64>().ok()?;
    if !n.is_finite() || n.abs() > MAX_SAFE {
        return None;
    }
    if (text.len() > 16 || text.contains(['e', 'E']))
        && Decimal::parse(text).ok()? != Decimal::parse(&n.to_string()).ok()?
    {
        return None;
    }
    Some((n, false))
}

impl<'a> Data<'a> {
    fn from_json(v: &'a Json) -> Self {
        match v {
            Json::Bool(v) => Self::Bool(*v),
            Json::String(s) => Self::Str(s),
            Json::Number(n) => Self::Raw(n.as_str()),
            Json::Array(a) => Self::Array(a.len(), a.iter().any(Json::is_null)),
            Json::Object(o) => Self::Object(o.len()),
            Json::Null => Self::Null,
        }
    }
    fn number(self, lang: Lang) -> Self {
        let (n, int) = match self {
            Self::Raw(raw) => {
                let Some(value) = checked_number(raw) else {
                    return Self::Invalid;
                };
                // The existing decoders materialise JSON decimal tokens as
                // Decimal/BigDecimal/ExactDecimal. Never borrow f64 semantics.
                if !value.1 && matches!(lang, Php | Python | Ruby) {
                    return Self::Invalid;
                }
                value
            }
            Self::Num(n, int) => (n, int),
            _ => return self,
        };
        if !n.is_finite() || n.abs() > MAX_SAFE || (lang == Php && int && n.abs() > i32::MAX as f64)
        {
            Self::Invalid
        } else {
            Self::Num(n, int)
        }
    }
    fn unary(self, lang: Lang, op: Unary) -> Self {
        use Data::*;
        use Unary::*;
        match (op, self) {
            (_, Invalid) => Invalid,
            (Not, Bool(b)) => Bool(!b),
            (Neg, value) => match value.number(lang) {
                Num(n, i) => Num(-n, i),
                _ => Invalid,
            },
            (Size | Strlen, TextLength(n)) => Num(n as f64, true),
            (Size | Strlen, Str(s)) => Num(
                match lang {
                    Js => s.encode_utf16().count(),
                    Ruby | Python => s.chars().count(),
                    Lua | Php => s.len(),
                } as f64,
                true,
            ),
            (Size | Count, Array(n, has_null)) => {
                if lang == Lua && has_null {
                    return Invalid;
                }
                Num(n as f64, true)
            }
            (Size, Object(n)) if matches!(lang, Python | Ruby) => Num(n as f64, true),
            (Guard(_), v @ Raw(_)) if matches!(v.number(lang), Invalid) => Invalid,
            (Guard(Test::Type), v) => Str(match v {
                Str(_) | TextLength(_) => "string",
                Num(..) | Raw(_) => "number",
                Bool(_) => "boolean",
                Null if lang == Lua => return Invalid,
                Array(..) | Object(_) if lang == Lua => "table",
                _ => "object",
            }),
            (Guard(test), v) => Bool(match test {
                Test::Text => matches!(v, Str(_) | TextLength(_)),
                Test::Array => matches!(v, Array(..)),
                Test::Bool => matches!(v, Bool(_)),
                Test::Object => matches!(v, Object(_)),
                Test::Null => matches!(v, Null),
                Test::Numeric if lang == Php && matches!(v, Str(_) | TextLength(_)) => {
                    return Invalid
                }
                Test::Numeric => matches!(v, Raw(_) | Num(..)),
                Test::Int if lang == Python && matches!(v, Bool(_)) => true,
                Test::Int | Test::Float => match v.number(lang) {
                    Invalid => return Invalid,
                    Num(_, int) => int == matches!(test, Test::Int),
                    _ => false,
                },
                Test::Type => unreachable!(),
            }),
            _ => Invalid,
        }
    }
    fn binary(self, lang: Lang, op: Op, other: Self) -> Self {
        use Data::*;
        use Op::*;
        let equal = |yes: bool| match op {
            Eq | StrictEq => Bool(yes),
            Ne | StrictNe => Bool(!yes),
            _ => Invalid,
        };
        match (self.number(lang), other.number(lang)) {
            (Invalid, _) | (_, Invalid) => Invalid,
            (Str(a), Str(b)) => match op {
                Contains => Bool(a.contains(b)),
                Prefix => Bool(a.starts_with(b)),
                Suffix => Bool(a.ends_with(b)),
                Eq | Ne if lang == Php => Invalid,
                _ => equal(a == b),
            },
            (Bool(a), Bool(b)) => equal(a == b),
            (Null, Null) => equal(true),
            (Null, _) | (_, Null)
                if matches!(lang, Js | Python | Ruby | Php)
                    && !(lang == Php && matches!(op, Eq | Ne)) =>
            {
                equal(false)
            }
            (Num(a, ai), Num(b, bi)) => {
                let ints = ai && bi;
                let n = match op {
                    Eq | Ne | StrictEq | StrictNe => {
                        return equal(
                            a == b
                                && !(lang == Php && matches!(op, StrictEq | StrictNe) && ai != bi),
                        )
                    }
                    Lt => return Bool(a < b),
                    Le => return Bool(a <= b),
                    Gt => return Bool(a > b),
                    Ge => return Bool(a >= b),
                    Add => a + b,
                    Sub => a - b,
                    Mul => a * b,
                    Div if lang == Ruby && ints => return Invalid,
                    Div => a / b,
                    Rem if lang == Php && !ints => return Invalid,
                    Rem => a % b,
                    FloorRem if ints => {
                        let m = a % b;
                        if m * b < 0.0 {
                            m + b
                        } else {
                            m
                        }
                    }
                    _ => return Invalid,
                };
                let integer = ints && (!matches!(op, Div) || (lang == Php && n.fract() == 0.0));
                Num(n, integer).number(lang)
            }
            _ => Invalid,
        }
    }
}

impl Node {
    fn lookup<'a>(steps: &[Step], row: &Row<'a>, lang: Lang) -> Data<'a> {
        use Data::*;
        if let Some(fields) = row.scalar {
            return match fields.token(steps) {
                None => Invalid,
                Some("null") => Null,
                Some("true") => Bool(true),
                Some("false") => Bool(false),
                Some(n) => Raw(n),
            };
        }
        if row.projected {
            let lookup = |steps: &[Step]| match row.item.get(&crate::projection::path(steps)) {
                Some(Json::Array(meta)) if meta[0].is_null() => {
                    let unit = match lang {
                        Lua | Php => 1,
                        Python | Ruby => 2,
                        Js => 3,
                    };
                    TextLength(meta[unit].as_u64().unwrap() as usize)
                }
                Some(Json::Array(meta)) => {
                    let count = meta[1].as_u64().unwrap() as usize;
                    if meta[0] == true {
                        Array(count, meta[2] == true)
                    } else {
                        Object(count)
                    }
                }
                Some(value) => Data::from_json(value),
                None => Invalid,
            };
            let result = lookup(steps);
            if lang == Js
                && matches!(result, Invalid)
                && matches!(steps.last(), Some(Step::Field(k)) if k == "length")
            {
                return lookup(&steps[..steps.len() - 1]).unary(lang, Unary::Size);
            }
            return result;
        }
        let mut v = row.item;
        for (pos, step) in steps.iter().enumerate() {
            let next = match (v, step) {
                (Json::Object(map), Step::Field(name)) => map.get(name),
                (Json::Array(a), Step::Index(i)) => a.get(*i),
                (Json::Array(_) | Json::String(_), Step::Field(key))
                    if lang == Js && key == "length" && pos + 1 == steps.len() =>
                {
                    return Data::from_json(v).unary(lang, Unary::Size)
                }
                _ => None,
            };
            let Some(found) = next else { return Invalid };
            v = found;
        }
        Data::from_json(v)
    }
    fn needs_length(&self) -> bool {
        match self {
            Node::Length => true,
            Node::Unary(_, v) => v.needs_length(),
            Node::Binary(_, a, b) => a.needs_length() || b.needs_length(),
            _ => false,
        }
    }
    fn eval<'a>(&'a self, row: &Row<'a>, lang: Lang) -> Data<'a> {
        use Data::*;
        match self {
            Node::Path { object, steps } if *object == row.key.is_some() => {
                Self::lookup(steps, row, lang)
            }
            Node::Key => row.key.map_or(Invalid, Str),
            Node::Index if row.key.is_none() => Num(row.index as f64, true),
            Node::Length if row.key.is_none() => Num(row.length as f64, true),
            Node::Number(n, i) => Num(*n, *i).number(lang),
            Node::Boolean(b) => Bool(*b),
            Node::String(s) => Str(s),
            Node::Null => Null,
            Node::Unary(op, e) => e.eval(row, lang).unary(lang, *op),
            Node::Binary(op, l, r) => {
                let a = l.eval(row, lang);
                match (op, a) {
                    (_, Invalid) => Invalid,
                    (Op::And, Bool(false)) | (Op::Or, Bool(true)) => a,
                    (Op::And | Op::Or, Bool(_)) => match r.eval(row, lang) {
                        Bool(b) => Bool(b),
                        _ => Invalid,
                    },
                    (Op::And | Op::Or, _) => Invalid,
                    _ => a.binary(lang, *op, r.eval(row, lang)),
                }
            }
            _ => Invalid,
        }
    }
}
// Keep quoted strings intact. The token cap also bounds recursion and AST depth.
pub(crate) fn lex(mut s: &str) -> Result<Vec<&str>, String> {
    let mut out = Vec::new();
    while !s.is_empty() {
        if out.len() >= 128 {
            return Err("expression too complex".into());
        }
        let b = s.as_bytes()[0];
        let n = match b {
            b' ' | b'\t' => {
                s = &s[1..];
                continue;
            }
            b'\'' | b'"' => {
                let end = s[1..].find(b as char).ok_or("unterminated string")? + 1;
                if s[1..end].contains(['\\', '$', '#']) {
                    return Err("unsupported string syntax".into());
                }
                end + 1
            }
            b'0'..=b'9' => {
                let mut n = s.bytes().take_while(u8::is_ascii_digit).count();
                if n > 1 && b == b'0' {
                    return Err("leading zero".into());
                }
                if s[n..].starts_with('.') {
                    let digits = s[n + 1..].bytes().take_while(u8::is_ascii_digit).count();
                    if digits == 0 {
                        return Err("expected fraction".into());
                    }
                    n += digits + 1;
                }
                n
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'_' | b'$' => s
                .bytes()
                .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$'))
                .count(),
            _ if s.starts_with("--") || s.starts_with("++") => {
                return Err("unsupported operator".into())
            }
            _ if b.is_ascii_punctuation() => {
                ["===", "!==", "==", "!=", "~=", "<=", ">=", "->", "&&", "||"]
                    .iter()
                    .find(|op| s.starts_with(**op))
                    .map_or(1, |op| op.len())
            }
            _ => return Err("unexpected character".into()),
        };
        out.push(&s[..n]);
        s = &s[n..];
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Lang {
    Js,
    Python,
    Ruby,
    Lua,
    Php,
}
use Lang::*;
struct Parser<'a> {
    lang: Lang,
    tokens: &'a [&'a str],
}

pub fn parse(lang: &str, source: &str) -> Result<Expr, String> {
    let dialect = lang;
    let lang = match lang {
        "javascript" | "typescript" => Js,
        "python" => Python,
        "ruby" => Ruby,
        "lua" => Lua,
        "php" => Php,
        _ => return Err("unsupported language".into()),
    };
    let source = source.trim_matches([' ', '\t', '\r', '\n']);
    if source.len() > 4096 || source.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return Err("expected short single-line return".into());
    }
    if let Some(body) = source.strip_prefix("return ") {
        let body = if lang == Php {
            body.strip_suffix(';')
        } else {
            Some(body)
        };
        if let Some(template) = body.and_then(|s| crate::templates::parse(dialect, s)) {
            return Ok(Expr {
                lang,
                root: Node::Guarded(Box::new(template)),
            });
        }
    }
    let tokens = lex(source)?;
    // Whitespace can turn a Ruby subscript into a method argument.
    if lang == Ruby
        && tokens.windows(2).any(|pair| {
            matches!(pair[1], "[" | "?")
                && pair[0].as_ptr().wrapping_add(pair[0].len()) != pair[1].as_ptr()
        })
    {
        return Err("ambiguous Ruby whitespace".into());
    }
    let mut parser = Parser {
        lang,
        tokens: &tokens,
    };
    parser.expect("return")?;
    let expr = parser.expression(0)?;
    if lang == Js {
        parser.eat(";");
    } else if lang == Php {
        parser.expect(";")?
    }
    if !parser.tokens.is_empty() {
        return Err("unsupported return expression".into());
    }
    Ok(Expr { lang, root: expr })
}

fn unquote(s: &str) -> Result<&str, String> {
    if s.starts_with(['\'', '"']) {
        Ok(&s[1..s.len() - 1])
    } else {
        Err("expected string literal".into())
    }
}

impl<'a> Parser<'a> {
    fn peek(&self) -> &'a str {
        self.tokens.first().copied().unwrap_or("")
    }
    fn take(&mut self) -> Result<&'a str, String> {
        let (token, rest) = self.tokens.split_first().ok_or("unexpected end")?;
        self.tokens = rest;
        Ok(token)
    }
    fn eat(&mut self, token: &str) -> bool {
        if self.peek() != token {
            return false;
        }
        self.tokens = &self.tokens[1..];
        true
    }
    fn expect(&mut self, token: &str) -> Result<(), String> {
        self.eat(token)
            .then_some(())
            .ok_or_else(|| format!("expected {token}"))
    }

    fn expression(&mut self, min: u8) -> Result<Node, String> {
        use Op::*;
        let mut compared = self.lang == Lua && self.peek() == "string";
        let mut left = self.atom()?;
        loop {
            let (op, prec) = match (self.lang, self.peek()) {
                (Python | Lua, "or") | (Js | Ruby | Php, "||") => (Or, 1),
                (Python | Lua, "and") | (Js | Ruby | Php, "&&") => (And, 2),
                (Js | Php, "===") => (StrictEq, 3),
                (_, "==") => (Eq, 3),
                (Js | Php, "!==") => (StrictNe, 3),
                (Js | Php | Ruby | Python, "!=") | (Lua, "~=") => (Ne, 3),
                (_, "<") => (Lt, 3),
                (_, ">") => (Gt, 3),
                (_, "<=") => (Le, 3),
                (_, ">=") => (Ge, 3),
                (Python, "in") => (Contains, 3),
                (_, "+") => (Add, 4),
                (_, "-") => (Sub, 4),
                (_, "*") => (Mul, 5),
                (_, "/") => (Div, 5),
                (Python | Ruby | Lua, "%") => (FloorRem, 5),
                (_, "%") => (Rem, 5),
                _ => break,
            };
            if prec < min {
                break;
            }
            if prec == 3 && compared {
                return Err("chained comparison".into());
            }
            compared |= prec == 3;
            self.take()?;
            let right = self.expression(prec + 1)?;
            left = if matches!(op, Contains) {
                binary(op, right, left)
            } else {
                binary(op, left, right)
            };
        }
        Ok(left)
    }

    fn path(&mut self, object: bool) -> Result<Node, String> {
        let mut steps = Vec::new();
        loop {
            if self.eat("[") {
                let key = self.take()?;
                if key.bytes().all(|b| b.is_ascii_digit()) {
                    let i = key.parse::<usize>().map_err(|_| "bad index")?;
                    let offset = usize::from(self.lang == Lua);
                    steps.push(Step::Index(
                        i.checked_sub(offset).ok_or("Lua indices start at 1")?,
                    ));
                } else if self.lang != Php {
                    steps.push(Step::Field(unquote(key)?.to_owned()));
                } else {
                    return Err("expected object property or array index".into());
                }
                self.expect("]")?;
            } else {
                let separator = match self.lang {
                    Js | Lua => ".",
                    Php => "->",
                    _ => break,
                };
                if self.peek() != separator || self.tokens.get(2) == Some(&"(") {
                    break;
                }
                self.take()?;
                let key = self.take()?;
                if !key.starts_with(|c: char| c == '_' || c.is_ascii_alphabetic())
                    || key.contains('$')
                {
                    return Err("expected static field".into());
                }
                if self.lang == Lua
                    && matches!(
                        key,
                        "and"
                            | "break"
                            | "do"
                            | "else"
                            | "elseif"
                            | "end"
                            | "false"
                            | "for"
                            | "function"
                            | "goto"
                            | "if"
                            | "in"
                            | "local"
                            | "nil"
                            | "not"
                            | "or"
                            | "repeat"
                            | "return"
                            | "then"
                            | "true"
                            | "until"
                            | "while"
                    )
                {
                    return Err("reserved Lua keyword".into());
                }
                steps.push(Step::Field(key.to_owned()));
            }
        }
        Ok(Node::Path { object, steps })
    }

    fn argument(&mut self) -> Result<Node, String> {
        self.expect("(")?;
        let arg = self.expression(0)?;
        self.expect(")")?;
        Ok(arg)
    }

    fn atom(&mut self) -> Result<Node, String> {
        use Op::*;
        use Unary::*;
        let lang = self.lang;
        let token = self.take()?;
        let expr = match (lang, token) {
            (_, "(") => {
                let arg = self.expression(0)?;
                self.expect(")")?;
                arg
            }
            (Php, "$item") | (Js | Lua | Python | Ruby, "item") => self.path(false)?,
            (Php, "$value") | (Js | Lua | Python | Ruby, "value") => self.path(true)?,
            (Php, "$key") | (Js | Lua | Python | Ruby, "key") => Node::Key,
            (Php, "$index") | (Js | Lua | Python | Ruby, "index") => Node::Index,
            (Php, "$length") | (Js | Lua | Python | Ruby, "length") => Node::Length,
            (Js | Php, "null") | (Python, "None") | (Ruby, "nil") => Node::Null,
            (Python, "True" | "False") | (Js | Lua | Ruby | Php, "true" | "false") => {
                Node::Boolean(matches!(token, "true" | "True"))
            }
            (_, "-") => unary(Neg, self.atom()?),
            (Python | Lua, "not") | (Js | Ruby | Php, "!") => {
                if lang == Lua && self.peek() == "string" {
                    return Err("parenthesize Lua find comparison".into());
                }
                unary(
                    Not,
                    if lang == Python {
                        self.expression(3)?
                    } else {
                        self.atom()?
                    },
                )
            }
            (Lua, "#") => unary(Size, self.atom()?),
            (Python, "len") => unary(Size, self.argument()?),
            (Php, "strlen") => unary(Strlen, self.argument()?),
            (Php, "count") => unary(Count, self.argument()?),
            (Js, "typeof") => unary(Guard(Test::Type), self.atom()?),
            (Js, "Array") => {
                self.expect(".")?;
                self.expect("isArray")?;
                unary(Guard(Test::Array), self.argument()?)
            }
            (Lua, "type") => unary(Guard(Test::Type), self.argument()?),
            (Python, "isinstance") => {
                self.expect("(")?;
                let arg = self.expression(0)?;
                self.expect(",")?;
                let ty = self.take()?;
                self.expect(")")?;
                type_check(arg, ty, lang)?
            }
            (Php, s) if s.starts_with("is_") => type_check(self.argument()?, s, lang)?,
            (Php, "str_contains" | "str_starts_with" | "str_ends_with") => {
                self.expect("(")?;
                let a = self.expression(0)?;
                self.expect(",")?;
                let b = self.expression(0)?;
                self.expect(")")?;
                binary(
                    match token {
                        "str_contains" => Contains,
                        "str_starts_with" => Prefix,
                        _ => Suffix,
                    },
                    a,
                    b,
                )
            }
            (Lua, "string") => {
                for expected in [".", "find", "("] {
                    self.expect(expected)?
                }
                let a = self.expression(0)?;
                self.expect(",")?;
                let b = self.expression(0)?;
                for expected in [",", "1", ",", "true", ")", "~=", "nil"] {
                    self.expect(expected)?
                }
                binary(Contains, a, b)
            }
            (_, s) if s.starts_with(['\'', '"']) => Node::String(unquote(s)?.to_owned()),
            (_, s) if s.as_bytes()[0].is_ascii_digit() => {
                let (n, int) = checked_number(s).ok_or("unsafe number")?;
                Node::Number(n, int)
            }
            _ => return Err("unsupported expression".into()),
        };
        if !matches!(lang, Js | Python | Ruby) || !self.eat(".") {
            return Ok(expr);
        }
        let method = self.take()?;
        let op = match (lang, method) {
            (Js, "length") | (Ruby, "length" | "size") => return Ok(unary(Size, expr)),
            (Ruby, "is_a") => {
                self.expect("?")?;
                self.expect("(")?;
                let ty = self.take()?;
                self.expect(")")?;
                return type_check(expr, ty, lang);
            }
            (Js, "includes") | (Ruby, "include") => Contains,
            (Js, "startsWith") | (Python, "startswith") | (Ruby, "start_with") => Prefix,
            (Js, "endsWith") | (Python, "endswith") | (Ruby, "end_with") => Suffix,
            _ => return Err("unsupported method".into()),
        };
        if lang == Ruby {
            self.expect("?")?
        }
        Ok(binary(op, expr, self.argument()?))
    }
}

fn binary(op: Op, a: Node, b: Node) -> Node {
    Node::Binary(op, Box::new(a), Box::new(b))
}
fn unary(op: Unary, arg: Node) -> Node {
    Node::Unary(op, Box::new(arg))
}
fn type_check(arg: Node, ty: &str, lang: Lang) -> Result<Node, String> {
    use Test::*;
    let test = match (lang, ty) {
        (Python, "str") | (Ruby, "String") | (Php, "is_string") => Text,
        (Python, "list") | (Ruby, "Array") | (Php, "is_array") => Array,
        (Python, "dict") | (Ruby, "Hash") | (Php, "is_object") => Object,
        (Python, "bool") | (Php, "is_bool") => Bool,
        (Python, "int") | (Ruby, "Integer") | (Php, "is_int") => Int,
        (Python, "float") | (Ruby, "Float") | (Php, "is_float") => Float,
        (Ruby, "Numeric") | (Php, "is_numeric") => Numeric,
        (Php, "is_null") => Null,
        _ => return Err("unsupported type check".into()),
    };
    Ok(unary(Unary::Guard(test), arg))
}

#[cfg(test)]
mod tests {
    use super::*;
    macro_rules! json { ($($t:tt)*) => {crate::row::parse(&serde_json::json!($($t)*).to_string()).unwrap()} }
    use Value::*;
    fn check(lang: &str, source: &str, item: &Json, key: Option<&str>, expected: Value) {
        let expr = parse(lang, source).unwrap();
        assert_eq!(
            expr.eval(&Row {
                item,
                key,
                index: 1,
                projected: false,
                scalar: None,
                length: 3
            }),
            expected,
            "{lang}: {source}"
        );
    }

    #[test]
    fn nested_static_paths() {
        let data = json!({"parts":[{"仓库 名":{"length":5}}]});
        for (lang, s) in [
            ("javascript", r#"return item.parts[0]["仓库 名"].length"#),
            (
                "typescript",
                r#"return item["parts"][0]["仓库 名"].length;"#,
            ),
            ("python", r#"return item["parts"][0]["仓库 名"]["length"]"#),
            ("ruby", r#"return item["parts"][0]["仓库 名"]["length"]"#),
            ("lua", r#"return item.parts[1]["仓库 名"].length"#),
        ] {
            check(lang, s, &data, None, Exact("5"))
        }
        check(
            "php",
            "return $item->items[1]->count;",
            &json!({"items":[null,{"count":3}]}),
            None,
            Exact("3"),
        );
        check("lua", "return item[2]", &json!([1, 2]), None, Exact("2"));
    }

    #[test]
    fn object_context_and_prepass() {
        let data = json!({"ok":true});
        check(
            "javascript",
            "return key.startsWith('x') && value.ok",
            &data,
            Some("xx"),
            Bool(true),
        );
        check(
            "php",
            "return $value->ok && str_ends_with($key, 'x');",
            &data,
            Some("xx"),
            Bool(true),
        );
        check("ruby", "return value['ok']", &data, None, Invalid);
        check("python", "return item['ok']", &data, Some("xx"), Invalid);
        let source = "return index < length && item.ok";
        assert!(parse("typescript", source).unwrap().needs_length());
        assert!(!parse("javascript", "return item.length")
            .unwrap()
            .needs_length());
        check("javascript", source, &data, None, Bool(true));
    }

    #[test]
    fn short_circuit_and_fallback() {
        let data = json!({"present":null,"n":1,"flag":true,"text":"1"});
        for (source, expected) in [
            ("return item.missing", Invalid),
            ("return item.present", Other),
            ("return item.present === null", Bool(true)),
            ("return item.text == 1", Invalid),
            ("return item.n && true", Invalid),
            ("return item.flag || item.missing", Bool(true)),
            ("return true && item.n", Invalid),
            ("return item.n / 0", Invalid),
            ("return (index + 2) * 3 % 7", Num(2.0)),
            ("return item.n > 0 && 1 / 0 > 0", Invalid),
        ] {
            check("javascript", source, &data, None, expected)
        }
        check(
            "python",
            "return not item['n'] > 2",
            &data,
            None,
            Bool(true),
        );
        check("ruby", "return item['n'] / 2", &data, None, Invalid);
        check("lua", "return #item", &json!([1, null]), None, Invalid);
    }

    #[test]
    fn exact_numeric_sort_key() {
        let data: Json = crate::row::parse(r#"{"id":90071992547409931234}"#).unwrap();
        check(
            "javascript",
            "return item.id",
            &data,
            None,
            Exact("90071992547409931234"),
        );
        check("javascript", "return item.id + 1", &data, None, Invalid);
        check("php", "return $item->id === 0;", &data, None, Invalid);
    }

    #[test]
    fn high_precision_arithmetic_falls_back() {
        let data: Json =
            crate::row::parse(r#"{"v":1.00000000000000000001,"tiny":1e-500}"#).unwrap();
        check(
            "javascript",
            "return item.v",
            &data,
            None,
            Exact("1.00000000000000000001"),
        );
        for s in [
            "return item.v > 1",
            "return item.v - 1",
            "return item.tiny == 0",
        ] {
            check("javascript", s, &data, None, Invalid);
        }
        for s in [
            "return item.v > 1.00000000000000000001",
            "return 9007199254740993",
        ] {
            assert!(parse("javascript", s).is_err());
        }
        assert_eq!(checked_number("9007199254740991"), Some((MAX_SAFE, true)));
        assert_eq!(checked_number("1.00000000000000000000"), Some((1.0, false)));
    }
    #[test]
    fn preserve_runtime_numeric_types() {
        let d: Json = crate::row::parse(r#"{"a":1.25,"id":9007199254740993}"#).unwrap();
        for (lang, s) in [
            ("javascript", "return typeof item.id"),
            ("php", "return $item->a * 2;"),
            ("python", "return isinstance(item['a'],float)"),
            ("ruby", "return item['a'].is_a?(Float)"),
        ] {
            check(lang, s, &d, None, Invalid)
        }
    }
    #[test]
    fn reject_ambiguous_syntax() {
        for (lang, s) in [
            ("javascript", "return item[index]"),
            ("javascript", "return\nitem.ok"),
            ("typescript", "return item.x; sideEffect();"),
            ("python", "return item.ok"),
            ("python", "return 1 < index < 4"),
            ("lua", "return item[0]"),
            ("lua", "return string.find(item.name,'.') ~= nil"),
            ("php", "return $item->$key;"),
            ("ruby", "return item ['x']"),
        ] {
            assert!(parse(lang, s).is_err(), "{s}")
        }
        assert!(parse("javascript", &format!("return {}true", "!".repeat(200))).is_err());
    }
    #[test]
    fn unicode_guards() {
        for (lang, s) in [
            (
                "javascript",
                r#"return typeof item.name === "string" && item.name.length === 4 && item.name.includes("品");"#,
            ),
            (
                "typescript",
                r#"return item.tags.length === 2 && item.name.startsWith("商品") && item.name.endsWith("😀");"#,
            ),
            (
                "python",
                r#"return isinstance(item["name"], str) and len(item["name"]) == 3 and "商品" in item["name"]"#,
            ),
            (
                "ruby",
                r#"return item["name"].is_a?(String) && item["name"].length == 3 && item["name"].include?("商品")"#,
            ),
            (
                "lua",
                r#"return type(item.name) == "string" and #item.name == 10 and #item.tags == 2 and string.find(item.name, "商品", 1, true) ~= nil"#,
            ),
            (
                "php",
                r#"return is_string($item->name) && strlen($item->name) === 10 && count($item->tags) === 2 && str_contains($item->name, "商品");"#,
            ),
        ] {
            check(
                lang,
                s,
                &json!({"name":"商品😀","tags":["x","y"]}),
                None,
                Bool(true),
            );
            check(
                lang,
                s,
                &json!({"name":"订单😀","tags":["x","y"]}),
                None,
                Bool(false),
            );
        }
    }
}
