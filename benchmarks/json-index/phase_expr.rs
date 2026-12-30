//! A deliberately small, typed expression language for price.mjs orders.
//! The caller must validate the fixture schema and fall back on Err or Invalid.
//! No engine calls, object access, coercion, interpolation or arbitrary functions.

pub struct Row<'a> {
    pub price: f64,
    pub id: u32,
    pub valid: bool,
    pub name: &'a str,
    pub tags: u32,
    pub shop: u32,
    pub index: u32,
    pub length: u32,
}

#[derive(Debug, PartialEq, Copy, Clone)]
pub enum Value<'a> {
    Num(f64),
    Bool(bool),
    Str(&'a str),
    Invalid,
}

#[derive(Debug, PartialEq, Copy, Clone)]
enum Kind {
    Int,
    Number,
    Bool,
    Text,
    Tags,
}
impl Kind {
    fn numeric(self) -> bool {
        matches!(self, Self::Int | Self::Number)
    }
}

#[derive(Debug, Copy, Clone)]
enum Op {
    And,
    Or,
    Eq,
    Ne,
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
enum Node {
    Price,
    Id,
    Valid,
    Name,
    TagCount,
    Shop,
    Index,
    Length,
    Number(f64),
    Boolean(bool),
    String(String),
    Not(Box<Expr>),
    Neg(Box<Expr>),
    Size(Unit, Box<Expr>),
    Binary(Op, Box<Expr>, Box<Expr>),
}
#[derive(Debug, Copy, Clone)]
enum Unit {
    Bytes,
    Chars,
    Utf16,
}

#[derive(Debug)]
pub struct Expr {
    kind: Kind,
    node: Node,
}
impl Expr {
    fn new(kind: Kind, node: Node) -> Self {
        Self { kind, node }
    }
    fn binary(op: Op, left: Self, right: Self) -> Result<Self, String> {
        use Kind::*;
        use Op::*;
        let (a, b) = (left.kind, right.kind);
        let numeric = a.numeric() && b.numeric();
        let kind = match op {
            And | Or if a == Bool && b == Bool => Bool,
            Contains | Prefix | Suffix if a == Text && b == Text => Bool,
            Eq | Ne if numeric || (a == b && a != Tags) => Bool,
            Lt | Le | Gt | Ge if numeric => Bool,
            Add | Sub | Mul | Rem | FloorRem if a == Int && b == Int => Int,
            Add | Sub | Mul | Div | Rem | FloorRem if numeric => Number,
            _ => return Err(format!("unsupported operands for {op:?}")),
        };
        Ok(Self::new(
            kind,
            Node::Binary(op, Box::new(left), Box::new(right)),
        ))
    }
    // Folding a type guard must never skip an arithmetic failure.
    fn field_kind(&self) -> Result<Kind, String> {
        use Node::*;
        match self.node {
            Price | Id | Valid | Name | TagCount | Shop | Index | Length => Ok(self.kind),
            _ => Err("type guards require a field".into()),
        }
    }
    fn size(self, unit: Unit) -> Result<Self, String> {
        match self.kind {
            Kind::Tags => Ok(Self::new(Kind::Int, Node::TagCount)),
            Kind::Text => Ok(Self::new(Kind::Int, Node::Size(unit, Box::new(self)))),
            _ => Err("expected array or string".into()),
        }
    }
    pub fn eval<'a>(&'a self, row: &Row<'a>) -> Value<'a> {
        use Node::*;
        use Op::*;
        use Value::*;
        match &self.node {
            Price if row.price.is_finite() => Num(row.price),
            Price => Invalid,
            Id => Num(row.id.into()),
            Valid => Bool(row.valid),
            Name => Str(row.name),
            TagCount => Num(row.tags.into()),
            Shop => Num(row.shop.into()),
            Index => Num(row.index.into()),
            Length => Num(row.length.into()),
            Number(n) => Num(*n),
            Boolean(b) => Bool(*b),
            String(s) => Str(s),
            Not(e) => match e.eval(row) {
                Bool(b) => Bool(!b),
                _ => Invalid,
            },
            Neg(e) => match e.eval(row) {
                Num(n) => Num(-n),
                _ => Invalid,
            },
            Size(unit, e) => {
                let Str(s) = e.eval(row) else { return Invalid };
                Num(match unit {
                    Unit::Bytes => s.len(),
                    Unit::Chars => s.chars().count(),
                    Unit::Utf16 => s.encode_utf16().count(),
                } as f64)
            }
            Binary(op, l, r) => {
                let a = l.eval(row);
                match (op, a) {
                    (_, Invalid) => return Invalid,
                    (And, Bool(false)) | (Or, Bool(true)) => return a,
                    (And | Or, Bool(_)) => return r.eval(row),
                    _ => {}
                }
                let b = r.eval(row);
                match (op, a, b) {
                    (_, _, Invalid) => Invalid,
                    (Eq, _, _) => Bool(a == b),
                    (Ne, _, _) => Bool(a != b),
                    (Contains, Str(s), Str(p)) => Bool(s.contains(p)),
                    (Prefix, Str(s), Str(p)) => Bool(s.starts_with(p)),
                    (Suffix, Str(s), Str(p)) => Bool(s.ends_with(p)),
                    (_, Num(x), Num(y)) => {
                        let n = match op {
                            Lt => return Bool(x < y),
                            Le => return Bool(x <= y),
                            Gt => return Bool(x > y),
                            Ge => return Bool(x >= y),
                            Add => x + y,
                            Sub => x - y,
                            Mul => x * y,
                            Div => x / y,
                            Rem => x % y,
                            FloorRem => {
                                let m = x % y;
                                if m * y < 0.0 {
                                    m + y
                                } else {
                                    m
                                }
                            }
                            _ => return Invalid,
                        };
                        if n.is_finite() && n.abs() <= 9_007_199_254_740_991.0 {
                            Num(n)
                        } else {
                            Invalid
                        }
                    }
                    _ => Invalid,
                }
            }
        }
    }
}

// Keep quoted strings intact. The token cap also bounds recursion and AST depth.
fn lex(mut s: &str) -> Result<Vec<&str>, String> {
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

#[derive(Clone, Copy, PartialEq)]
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
    if matches!(lang, Js | Php) {
        parser.expect(";")?
    }
    if !parser.tokens.is_empty() || expr.kind == Kind::Tags {
        return Err("unsupported return expression".into());
    }
    Ok(expr)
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

    fn expression(&mut self, min: u8) -> Result<Expr, String> {
        use Op::*;
        let mut compared = self.lang == Lua && self.peek() == "string";
        let mut left = self.atom()?;
        loop {
            let (op, prec) = match (self.lang, self.peek()) {
                (Python | Lua, "or") | (Js | Ruby | Php, "||") => (Or, 1),
                (Python | Lua, "and") | (Js | Ruby | Php, "&&") => (And, 2),
                (Js | Php, "===") | (_, "==") => (Eq, 3),
                (Js | Php, "!==") | (Js | Php | Ruby | Python, "!=") | (Lua, "~=") => (Ne, 3),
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
            let token = self.take()?;
            let right = self.expression(prec + 1)?;
            let (a, b) = (left.kind, right.kind);
            if (self.lang == Ruby && token == "/" && a == Kind::Int && b == Kind::Int)
                || (self.lang == Php
                    && ((token == "%" && (a != Kind::Int || b != Kind::Int))
                        || (matches!(op, Eq | Ne)
                            && (a != b
                                || (a == Kind::Number && token.len() == 3)
                                || (a == Kind::Text && token.len() == 2)))))
                || (matches!(self.lang, Lua | Python | Ruby)
                    && token == "%"
                    && (a != Kind::Int || b != Kind::Int))
            {
                return Err("unsupported numeric conversion".into());
            }
            left = if matches!(op, Contains) {
                Expr::binary(op, right, left)?
            } else {
                Expr::binary(op, left, right)?
            };
        }
        Ok(left)
    }

    fn key(&mut self) -> Result<&'a str, String> {
        match self.lang {
            Python | Ruby => {
                self.expect("[")?;
                let key = unquote(self.take()?)?;
                self.expect("]")?;
                Ok(key)
            }
            _ => {
                self.expect(if self.lang == Php { "->" } else { "." })?;
                self.take()
            }
        }
    }
    fn field(&mut self) -> Result<Expr, String> {
        use Kind::*;
        let (kind, node) = match self.key()? {
            "price" => (Number, Node::Price),
            "id" => (Int, Node::Id),
            "valid" => (Bool, Node::Valid),
            "name" => (Text, Node::Name),
            "tags" => (Tags, Node::TagCount),
            "info" if self.key()? == "shop" => (Int, Node::Shop),
            _ => return Err("unknown order field".into()),
        };
        Ok(Expr::new(kind, node))
    }

    fn argument(&mut self) -> Result<Expr, String> {
        self.expect("(")?;
        let arg = self.expression(0)?;
        self.expect(")")?;
        Ok(arg)
    }

    fn atom(&mut self) -> Result<Expr, String> {
        use Kind::*;
        use Op::*;
        let lang = self.lang;
        let token = self.take()?;
        let expr = match (lang, token) {
            (_, "(") => {
                let e = self.expression(0)?;
                self.expect(")")?;
                e
            }
            (Php, "$item") | (Js | Lua | Ruby | Python, "item") => self.field()?,
            (Php, "$index") | (Js | Lua | Ruby | Python, "index") => Expr::new(Int, Node::Index),
            (Php, "$length") | (Js | Lua | Ruby | Python, "length") => Expr::new(Int, Node::Length),
            (Python, "True" | "False") | (Js | Lua | Ruby | Php, "true" | "false") => {
                Expr::new(Bool, Node::Boolean(matches!(token, "true" | "True")))
            }
            (_, "-") => {
                let e = self.atom()?;
                if !e.kind.numeric() {
                    return Err("expected number".into());
                }
                Expr::new(e.kind, Node::Neg(Box::new(e)))
            }
            (Python | Lua, "not") | (Js | Ruby | Php, "!") => {
                if lang == Lua && self.peek() == "string" {
                    return Err("parenthesize Lua find comparison".into());
                }
                let e = if lang == Python {
                    self.expression(3)?
                } else {
                    self.atom()?
                };
                if e.kind != Bool {
                    return Err("expected boolean".into());
                }
                Expr::new(Bool, Node::Not(Box::new(e)))
            }
            (Lua, "#") => self.atom()?.size(Unit::Bytes)?,
            (Python, "len") => self.argument()?.size(Unit::Chars)?,
            (Php, "strlen" | "count") => {
                let e = self.argument()?;
                if e.kind != if token == "strlen" { Text } else { Tags } {
                    return Err("unexpected argument".into());
                }
                e.size(Unit::Bytes)?
            }
            (Js, "typeof") | (Lua, "type") => {
                let arg = if lang == Js {
                    self.atom()?
                } else {
                    self.argument()?
                };
                let name = match arg.field_kind()? {
                    Text => "string",
                    Bool => "boolean",
                    Number | Int => "number",
                    Tags if lang == Js => "object",
                    Tags => "table",
                };
                Expr::new(Text, Node::String(name.to_owned()))
            }
            (Python, "isinstance") => {
                self.expect("(")?;
                let arg = self.expression(0)?;
                self.expect(",")?;
                let ty = self.take()?;
                self.expect(")")?;
                type_check(arg.field_kind()?, ty, lang)?
            }
            (Php, "is_string" | "is_bool" | "is_array" | "is_int" | "is_numeric") => {
                type_check(self.argument()?.field_kind()?, token, lang)?
            }
            (Php, "str_contains" | "str_starts_with" | "str_ends_with") => {
                self.expect("(")?;
                let a = self.expression(0)?;
                self.expect(",")?;
                let b = self.expression(0)?;
                self.expect(")")?;
                Expr::binary(
                    match token {
                        "str_contains" => Contains,
                        "str_starts_with" => Prefix,
                        _ => Suffix,
                    },
                    a,
                    b,
                )?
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
                Expr::binary(Contains, a, b)?
            }
            (_, s) if s.starts_with(['\'', '"']) => {
                Expr::new(Text, Node::String(unquote(s)?.to_owned()))
            }
            (_, s) if s.as_bytes()[0].is_ascii_digit() => {
                let n = s.parse::<f64>().map_err(|_| "bad numeric literal")?;
                if n > 9_007_199_254_740_991.0 {
                    return Err("unsafe number".into());
                }
                Expr::new(if s.contains('.') { Number } else { Int }, Node::Number(n))
            }
            _ => return Err("unsupported expression".into()),
        };
        if !matches!(lang, Js | Python | Ruby) || !self.eat(".") {
            return Ok(expr);
        }
        let method = self.take()?;
        let op = match (lang, method) {
            (Js, "length") => return expr.size(Unit::Utf16),
            (Ruby, "length" | "size") => return expr.size(Unit::Chars),
            (Ruby, "is_a") => {
                self.expect("?")?;
                self.expect("(")?;
                let ty = self.take()?;
                self.expect(")")?;
                return type_check(expr.field_kind()?, ty, lang);
            }
            (Js, "includes") | (Ruby, "include") => Contains,
            (Js, "startsWith") | (Python, "startswith") | (Ruby, "start_with") => Prefix,
            (Js, "endsWith") | (Python, "endswith") | (Ruby, "end_with") => Suffix,
            _ => return Err("unsupported method".into()),
        };
        if lang == Ruby {
            self.expect("?")?
        }
        Expr::binary(op, expr, self.argument()?)
    }
}

fn type_check(kind: Kind, ty: &str, lang: Lang) -> Result<Expr, String> {
    use Kind::*;
    let matched = match (lang, ty) {
        (Python, "str") | (Ruby, "String") | (Php, "is_string") => kind == Text,
        (Python, "list") | (Ruby, "Array") | (Php, "is_array") => kind == Tags,
        (Python, "bool") | (Php, "is_bool") => kind == Bool,
        (Ruby, "Numeric") | (Php, "is_numeric") if kind.numeric() => true,
        (Python, "int") | (Ruby, "Integer") | (Php, "is_int") if kind == Int => true,
        _ => return Err("unsupported type check".into()),
    };
    Ok(Expr::new(Bool, Node::Boolean(matched)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use Value::*;
    fn sample() -> Row<'static> {
        Row {
            price: 100.25,
            id: 99,
            valid: true,
            name: "商品😀",
            tags: 2,
            shop: 123,
            index: 99,
            length: 500000,
        }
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
            let expr = parse(lang, s).unwrap();
            assert_eq!(expr.eval(&sample()), Bool(true), "{lang}");
            assert_eq!(
                expr.eval(&Row {
                    name: "订单😀",
                    ..sample()
                }),
                Bool(false),
                "{lang}"
            );
        }
    }

    #[test]
    fn precedence_and_short_circuit() {
        for (s, expected) in [
            ("return (item.id % 97) * 2 + item.info.shop;", Num(127.0)),
            (
                "return item.valid && (item.id % 7 === 0 || item.price * 2 >= 250);",
                Bool(false),
            ),
            (
                "return index < length && item.info.shop === 123 && item.id % 5 !== 0;",
                Bool(true),
            ),
            ("return item.name;", Str("商品😀")),
            ("return true || 1 / 0 > 0;", Bool(true)),
            ("return false && 1 % 0 > 0;", Bool(false)),
            ("return true && 1 / 0 > 0;", Invalid),
        ] {
            assert_eq!(parse("javascript", s).unwrap().eval(&sample()), expected);
        }
    }

    #[test]
    fn reject_unproven_semantics() {
        for (lang, s) in [
            ("javascript", "return\nitem.price;"),
            ("javascript", "return item.price; sideEffect();"),
            ("javascript", "return item.price > '2';"),
            ("javascript", "return item.tags;"),
            ("javascript", "return typeof (1 / 0);"),
            ("javascript", "return item.id--1;"),
            ("javascript", "return item.constructor();"),
            ("python", "return 1 < index < length"),
            ("python", "return item.price"),
            ("ruby", "return item ['price']"),
            ("lua", "return string.find(item.name, '.') ~= nil"),
            ("php", "return $item->price === 1.0;"),
            ("php", "return $item->price % 2;"),
            ("ruby", "return item['id'] / 4"),
        ] {
            assert!(parse(lang, s).is_err(), "{s}");
        }
        assert!(parse("javascript", &format!("return {}true;", "!".repeat(500))).is_err());
    }
}
