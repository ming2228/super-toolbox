//! Straight-line expressions use register indices instead of looking up
//! bindings or dispatching recursively on every row. Unsupported statements
//! keep the complete program on the interpreter, including its catch scopes.
use super::{finish_edits, ops, Env, Expr, Program, Slot, Statement, D, MAX_BYTES};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hasher};

#[derive(Default)]
pub(super) struct Scratch {
    pub slots: Vec<Slot>,
    pub memo: Vec<Option<D>>,
    pub regs: Vec<D>,
    pub cache: Cache,
}

#[derive(Default)]
pub(super) struct Cache {
    entries: Vec<Option<(u8, Box<str>, D)>>,
    pub hits: usize,
    pub lookups: usize,
}
impl Cache {
    fn index(input: &str) -> usize {
        let mut h = DefaultHasher::new();
        h.write(input.as_bytes());
        h.finish() as usize & 255
    }
    pub fn get(&mut self, kind: u8, input: &str) -> Option<D> {
        if input.len() > 1024 {
            return None;
        }
        self.lookups = self.lookups.saturating_add(1);
        if self.entries.is_empty() {
            return None;
        }
        let (k, key, value) = self.entries[Self::index(input)].as_ref()?;
        if *k != kind || key.as_ref() != input {
            return None;
        }
        self.hits = self.hits.saturating_add(1);
        Some(value.clone())
    }
    pub fn put(&mut self, kind: u8, input: &str, v: &D) {
        if input.len() > 1024 || v.json().is_some_and(|s| s.len() > 1024) {
            return;
        }
        if self.entries.is_empty() {
            self.entries.resize_with(256, || None);
        }
        self.entries[Self::index(input)] = Some((kind, input.into(), v.clone()));
    }
}

enum Op {
    Field(bool, usize),
    Const(D),
    Index,
    Length,
    Copy(usize),
    Binary(&'static str, usize, usize),
}
struct Instruction {
    pc: usize,
    op: Op,
    store: Option<(bool, usize)>,
}
enum Output {
    Scalar(usize),
    Array(Vec<usize>),
    Root(bool),
}
pub(super) struct Code {
    instructions: Vec<Instruction>,
    output: Output,
}
#[derive(Default)]
struct Builder {
    locals: HashMap<String, usize>,
    instructions: Vec<Instruction>,
}
impl Builder {
    fn expr(&mut self, e: &Expr, pc: usize, terminal: bool, lang: &str) -> Option<usize> {
        let op = match e {
            Expr::Field(item, id) => Op::Field(*item, *id),
            Expr::Fold(v) => Op::Const(v.clone()),
            Expr::Var(k) => match self.locals.get(k) {
                Some(i) => Op::Copy(*i),
                None if k == "index" => Op::Index,
                None if k == "length" => Op::Length,
                _ => return None,
            },
            Expr::Binary(name, left, right) => {
                let name = [
                    "+", "-", "*", "/", "%", "**", "===", "!==", "==", "!=", "~=", "<", ">", "<=",
                    ">=",
                ]
                .into_iter()
                .find(|&s| s == name)?;
                if name == "/" && !terminal && matches!(lang, "python" | "php" | "lua") {
                    return None;
                }
                Op::Binary(
                    name,
                    self.expr(left, pc, false, lang)?,
                    self.expr(right, pc, false, lang)?,
                )
            }
            _ => return None,
        };
        let id = self.instructions.len();
        self.instructions.push(Instruction {
            pc,
            op,
            store: None,
        });
        Some(id)
    }
}
impl Code {
    pub fn compile(plan: &Program) -> Option<Self> {
        if plan.constant.is_some() {
            return None;
        }
        let lang = &plan.lang;
        let mut b = Builder::default();
        for (pc, s) in plan.steps.iter().enumerate() {
            match s {
                Statement::Bind(k, x, _) | Statement::Set(k, x) => {
                    let id = b.expr(x, pc, false, lang)?;
                    b.locals.insert(k.clone(), id);
                }
                Statement::Put(root, key, x) => {
                    let id = b.expr(x, pc, false, lang)?;
                    b.instructions[id].store = Some((root == "item", plan.fields.find(key)?));
                }
                Statement::Return(x) if pc + 1 == plan.steps.len() => {
                    let output = match x {
                        Expr::Var(k) if plan.writes && matches!(k.as_str(), "item" | "value") => {
                            Output::Root(k == "item")
                        }
                        Expr::Array(xs) => Output::Array(
                            xs.iter()
                                .map(|x| b.expr(x, pc, false, lang))
                                .collect::<Option<_>>()?,
                        ),
                        _ => Output::Scalar(b.expr(x, pc, true, lang)?),
                    };
                    // One fuel unit per expression, plus the terminal array.
                    if b.instructions.len() + usize::from(matches!(output, Output::Array(_))) > 8192
                    {
                        return None;
                    }
                    return Some(Self {
                        instructions: b.instructions,
                        output,
                    });
                }
                _ => return None,
            }
        }
        None
    }
    pub fn run(&self, env: &mut Env<'_>, regs: &mut Vec<D>, out: &mut Vec<u8>) -> Option<()> {
        let is_item = env.root == "item";
        regs.reserve(self.instructions.len());
        for i in &self.instructions {
            #[cfg(any(target_arch = "wasm32", test))]
            crate::sample::step(i.pc);
            let v = match &i.op {
                Op::Field(item, id) if *item == is_item => env.field(*id),
                Op::Const(v) => Some(v.clone()),
                Op::Index if is_item => Some(D::int(env.index as i64)),
                Op::Length if is_item => Some(D::int(env.length as i64)),
                Op::Copy(id) => Some(regs[*id].clone()),
                Op::Binary(op, a, b) => ops::binary(&env.program.lang, op, &regs[*a], &regs[*b]),
                _ => None,
            };
            let Some(v) = v else {
                #[cfg(any(target_arch = "wasm32", test))]
                match i.op {
                    Op::Field(..) => crate::sample::fail("字段不存在或当前成员类型不支持该字段"),
                    Op::Binary(..) => crate::sample::fail("操作数类型或精度需要原语言处理"),
                    _ => {}
                }
                return None;
            };
            env.charge(&v)?;
            if let Some((root, id)) = i.store {
                if root != is_item {
                    return None;
                }
                v.json()?;
                env.store(id, i.pc, v.clone())?;
            }
            regs.push(v);
        }
        #[cfg(any(target_arch = "wasm32", test))]
        crate::sample::step(env.program.steps.len() - 1);
        match &self.output {
            Output::Scalar(id) => out.extend_from_slice(regs[*id].json()?.as_bytes()),
            Output::Root(item) if *item == is_item => {
                return finish_edits(env.source?, &env.slots, &env.program.fields.names, out)
            }
            Output::Root(_) => return None,
            Output::Array(ids) => {
                let size = ids
                    .iter()
                    .try_fold(2 + ids.len().saturating_sub(1), |n, &id| {
                        n.checked_add(regs[id].json()?.len())
                    })?;
                if size > MAX_BYTES || size > env.bytes {
                    return None;
                }
                out.reserve(size);
                out.push(b'[');
                for (i, &id) in ids.iter().enumerate() {
                    if i > 0 {
                        out.push(b',');
                    }
                    out.extend_from_slice(regs[id].json()?.as_bytes());
                }
                out.push(b']');
            }
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::compile;
    use super::*;
    #[test]
    fn register_program_matches_interpreter_after_fallback_and_reassignment() {
        for source in [
            "item.quantity += index; item.amount=item.quantity+2; return [item.id,index,item.quantity,item.amount]",
            "let n=item.quantity+index; n=n+1; item.amount=n; return item",
            "return item.quantity / 100",
            "return [item.id,item.quantity,length]",
        ]{
            let mut plan=compile("javascript",source,"UTC",false).unwrap();
            let code=plan.code.take().expect(source);
            let rows=[
                r#"{"quantity":2,"id":9007199254740993}"#,
                r#"{"id":7}"#,
                r#"{"quantity":-0,"id":12}"#,
                r#"{"quantity":1.25,"id":11}"#,
                r#"{"quantity":9007199254740992,"id":42}"#,
                r#"{"quantity":"3","id":"42"}"#,
                r#"{"quantity":9,"id":1}"#,
            ];
            let reference:Vec<_>=rows.iter().enumerate().map(|(i,row)|plan.result(row,None,i,rows.len())).collect();
            plan.code=Some(code);
            for (i,row) in rows.iter().enumerate() {
                assert_eq!(plan.result(row,None,i,rows.len()),reference[i],"{source} / {row}");
            }
            let scratch=plan.scratch.lock().unwrap();
            assert!(scratch.regs.is_empty() && scratch.regs.capacity()>0);
            assert!(scratch.slots.is_empty() && scratch.slots.capacity()>0);
        }
    }
    #[test]
    fn cache_is_bounded_and_checks_full_key_and_operation() {
        let mut cache = Cache::default();
        for i in 0..2000 {
            cache.put(1, &i.to_string(), &D::int(i));
        }
        assert_eq!(cache.entries.len(), 256);
        assert!(cache.get(2, "1999").is_none());
        assert_eq!(cache.get(1, "1999").unwrap().json(), Some("1999"));
        let collision = (2000..)
            .map(|i| i.to_string())
            .find(|s| Cache::index(s) == Cache::index("1999"))
            .unwrap();
        assert!(cache.get(1, &collision).is_none());
        let long = "1".repeat(1025);
        cache.put(1, &long, &D::int(1));
        cache.put(1, "too-long", &D::raw(&long));
        assert!(cache.get(1, &long).is_none() && cache.get(1, "too-long").is_none());
    }
    #[test]
    fn javascript_integer_boundaries_and_fallbacks() {
        for lang in ["javascript", "typescript"] {
            let plan = compile(lang, "return item.x+1", "UTC", false).unwrap();
            assert_eq!(plan.execution_stats(), (0, 0, true));
            for (token, want) in [
                ("999999999999999", Some("1000000000000000")),
                ("-999999999999999", Some("-999999999999998")),
                ("9007199254740990", Some("9007199254740991")),
                ("9007199254740991", None),
                ("9007199254740993", None),
                ("-0", None),
                ("1e-7", None),
                ("1.25", Some("2.25")),
            ] {
                let row = format!(r#"{{"x":{token}}}"#);
                assert_eq!(
                    plan.result(&row, None, 0, 1).as_deref(),
                    want,
                    "{lang} {token}"
                );
            }
            let id = compile(lang, "return [item.x,index]", "UTC", false).unwrap();
            assert_eq!(
                id.result(r#"{"x":9007199254740993}"#, None, 0, 1)
                    .as_deref(),
                Some("[9007199254740993,0]")
            );
        }
    }
    #[test]
    fn compiled_formats_preserve_literals_and_timezone() {
        let plan = compile(
            "typescript",
            "return dayjs(item.d).format('YYYY[年]MM-DD HH:mm:ss Z')",
            "Asia/Shanghai",
            false,
        )
        .unwrap();
        assert_eq!(plan.formats.len(), 1);
        for input in [r#"{"d":"2025-01-01T01:02:03Z"}"#, r#"{"d":1735693323000}"#] {
            assert_eq!(
                plan.result(input, None, 0, 1).as_deref(),
                Some(r#""2025年01-01 09:02:03 +08:00""#)
            );
        }
    }
    #[test]
    fn map_join_matches_materialized_array() {
        let fused = compile(
            "javascript",
            "return JSON.parse(item.p).map(x=>x).join('|')",
            "UTC",
            false,
        )
        .unwrap();
        let materialized = compile(
            "javascript",
            "const a=JSON.parse(item.p).map(x=>x); return a.join('|')",
            "UTC",
            false,
        )
        .unwrap();
        for row in [
            r#"{"p":"[1,2,3]"}"#,
            r#"{"p":"[]"}"#,
            r#"{"p":"[null,true,1.25,\"a,b\"]"}"#,
            r#"{"p":"[{}]"}"#,
            r#"{"p":"[9007199254740993]"}"#,
            r#"{"p":"bad"}"#,
            r#"{"p":"[1,2,3]"}"#,
        ] {
            assert_eq!(
                fused.result(row, None, 0, 1),
                materialized.result(row, None, 0, 1),
                "{row}"
            );
        }
        assert_eq!(
            fused.result(r#"{"p":"[1,2,3]"}"#, None, 0, 1).as_deref(),
            Some(r#""1|2|3""#)
        );
    }
}
