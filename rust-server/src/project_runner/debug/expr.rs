// Read-only evaluator. No Java method invocation, class loading or assignment.
use serde_json::{json, Value};
use std::cmp::Ordering;
type R<T> = Result<T, String>;
#[derive(Clone, Debug, PartialEq)]
enum Atom {
    Int(i128),
    Float(f64),
    Text(String),
    Bool(bool),
    Null,
    Obj(String),
}
impl Atom {
    fn read(v: &Value) -> R<Self> {
        if v["null"] == true {
            return Ok(Self::Null);
        }
        let s = v["value"].as_str().ok_or("变量无值")?;
        if s == "[已脱敏]" {
            return Err("不允许计算敏感字段".into());
        }
        let ty = v["type"].as_str().unwrap_or("");
        if ty.ends_with("String") || ty == "char" {
            return Ok(Self::Text(s.into()));
        }
        if s == "null" {
            return Ok(Self::Null);
        }
        if let Ok(n) = s.parse::<i128>() {
            return Ok(Self::Int(n));
        }
        if let Ok(n) = s.parse::<f64>() {
            return Ok(Self::Float(n));
        }
        if let Ok(b) = s.parse::<bool>() {
            return Ok(Self::Bool(b));
        }
        if let Some(id) = v["objectId"].as_str() {
            return Ok(Self::Obj(id.into()));
        }
        Ok(Self::Text(s.into()))
    }
    fn render(&self) -> String {
        match self {
            Self::Int(i) => i.to_string(),
            Self::Float(v) => v.to_string(),
            Self::Text(t) => t.clone(),
            Self::Bool(b) => b.to_string(),
            Self::Null => "null".into(),
            Self::Obj(id) => format!("@{id}"),
        }
    }
    fn bool(&self) -> R<bool> {
        if let Self::Bool(b) = self {
            Ok(*b)
        } else {
            Err("条件须为布尔值".into())
        }
    }
    fn float(&self) -> R<f64> {
        match self {
            Self::Int(i) => Ok(*i as f64),
            Self::Float(n) => Ok(*n),
            _ => Err("需要数字".into()),
        }
    }
    fn op(self, op: &str, b: Self) -> R<Self> {
        use Atom::*;
        if matches!(op, "&&" | "||") {
            return Ok(Bool(if op == "&&" {
                self.bool()? && b.bool()?
            } else {
                self.bool()? || b.bool()?
            }));
        }
        if op == "+" && (matches!(self, Text(_)) || matches!(b, Text(_))) {
            return Ok(Text(self.render() + &b.render()));
        }
        if matches!(op, "==" | "!=" | ">" | "<" | ">=" | "<=") {
            let ord = match (&self, &b) {
                (Int(a), Int(b)) => Some(a.cmp(b)),
                (Int(_) | Float(_), Int(_) | Float(_)) => self.float()?.partial_cmp(&b.float()?),
                (Text(a), Text(b)) => Some(a.cmp(b)),
                _ if self == b => Some(Ordering::Equal),
                _ => None,
            };
            if op == "==" || op == "!=" {
                return Ok(Bool((ord == Some(Ordering::Equal)) == (op == "==")));
            }
            let o = ord.ok_or("不可比较的类型")?;
            return Ok(Bool(match op {
                ">" => o.is_gt(),
                "<" => o.is_lt(),
                ">=" => o.is_ge(),
                _ => o.is_le(),
            }));
        }
        if let (Int(x), Int(y)) = (&self, &b) {
            return match op {
                "+" => x.checked_add(*y),
                "-" => x.checked_sub(*y),
                "*" => x.checked_mul(*y),
                "/" => x.checked_div(*y),
                _ => x.checked_rem(*y),
            }
            .map(Int)
            .ok_or("整数溢出或除零".into());
        }
        let (x, y) = (self.float()?, b.float()?);
        let n = match op {
            "+" => x + y,
            "-" => x - y,
            "*" => x * y,
            "/" => x / y,
            _ => x % y,
        };
        if !n.is_finite() {
            return Err("计算结果超限".into());
        }
        Ok(Float(n))
    }
}
struct Parser<'a, F> {
    s: &'a str,
    get: F,
}
impl<F: FnMut(&str) -> R<Value>> Parser<'_, F> {
    fn take(&mut self, t: &str) -> bool {
        self.s = self.s.trim_start();
        if let Some(rest) = self.s.strip_prefix(t) {
            self.s = rest;
            true
        } else {
            false
        }
    }
    fn parse(&mut self, min: u8, depth: u8, skip: bool) -> R<Atom> {
        if depth > 32 {
            return Err("表达式嵌套过深".into());
        }
        let mut v = if self.take("(") {
            let v = self.parse(0, depth + 1, skip)?;
            if !self.take(")") {
                return Err("缺少右括号".into());
            }
            v
        } else if self.take("!") {
            let a = self.parse(7, depth + 1, skip)?;
            Atom::Bool(skip || !a.bool()?)
        } else if self.take("-") {
            let a = self.parse(7, depth + 1, skip)?;
            if skip {
                Atom::Null
            } else {
                Atom::Int(0).op("-", a)?
            }
        } else if self.s.starts_with('"') {
            let mut it = serde_json::Deserializer::from_str(self.s).into_iter::<String>();
            let text = it.next().and_then(Result::ok).ok_or("字符串格式无效")?;
            self.s = &self.s[it.byte_offset()..];
            Atom::Text(text)
        } else {
            let end = self
                .s
                .find(|c: char| !c.is_alphanumeric() && !"_$.[]".contains(c))
                .unwrap_or(self.s.len());
            let (token, rest) = self.s.split_at(end);
            self.s = rest;
            if token.is_empty() {
                return Err("表达式缺少操作数".into());
            }
            if skip {
                Atom::Null
            } else {
                match token {
                    "true" => Atom::Bool(true),
                    "false" => Atom::Bool(false),
                    "null" => Atom::Null,
                    _ if token.starts_with(|c: char| c.is_ascii_digit()) => {
                        if let Ok(i) = token.trim_end_matches('L').parse::<i128>() {
                            Atom::Int(i)
                        } else {
                            Atom::Float(token.parse().map_err(|_| "无效数字")?)
                        }
                    }
                    _ => Atom::read(&(self.get)(token)?)?,
                }
            }
        };
        loop {
            self.s = self.s.trim_start();
            let Some((op, p)) = [
                ("||", 1),
                ("&&", 2),
                ("==", 3),
                ("!=", 3),
                ("<=", 4),
                (">=", 4),
                (">", 4),
                ("<", 4),
                ("+", 5),
                ("-", 5),
                ("*", 6),
                ("/", 6),
                ("%", 6),
            ]
            .into_iter()
            .find(|(op, p)| *p >= min && self.s.starts_with(op)) else {
                break;
            };
            self.s = &self.s[op.len()..];
            let bypass = skip || (op == "&&" && !v.bool()?) || (op == "||" && v.bool()?);
            let rhs = self.parse(p + 1, depth + 1, bypass)?;
            if !bypass {
                v = v.op(op, rhs)?;
                if matches!(&v,Atom::Text(t) if t.len()>8192) {
                    return Err("表达式结果过长".into());
                }
            }
        }
        Ok(v)
    }
}
pub(super) fn eval(s: &str, get: impl FnMut(&str) -> R<Value>) -> R<Value> {
    if s.len() > 512 {
        return Err("表达式过长".into());
    }
    let mut parser = Parser { s, get };
    let a = parser.parse(0, 0, false)?;
    if !parser.s.trim().is_empty() {
        return Err("仅支持字段读取、下标、四则运算和比较，不执行方法或赋值".into());
    }
    let ty = match a {
        Atom::Int(_) => "long",
        Atom::Float(_) => "double",
        Atom::Bool(_) => "boolean",
        Atom::Text(_) => "String",
        Atom::Null => "null",
        Atom::Obj(_) => "object",
    };
    let mut v = json!({"name":s,"type":ty,"value":a.render()});
    if let Atom::Obj(id) = a {
        v["objectId"] = json!(id);
    }
    Ok(v)
}
#[test]
fn expressions() {
    let get = |_: &str| Ok(json!({"type":"long","value":"9007199254740993"}));
    assert_eq!(
        eval("id == 9007199254740993L && (2+3)*4 == 20", get).unwrap()["value"],
        "true"
    );
    assert_eq!(
        eval("id == 9007199254740992", get).unwrap()["value"],
        "false"
    );
    assert_eq!(
        eval("true || absent.bad > 3", |_| panic!()).unwrap()["value"],
        "true"
    );
    for s in ["id=1", "id.delete()", "1/0", "x;exit"] {
        assert!(eval(s, get).is_err());
    }
}
