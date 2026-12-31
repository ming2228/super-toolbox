//! Static field slots, constant folding and per-row reuse of pure conversions.
//! Never cache a runtime failure. Assignment invalidates all cached conversions
//! of that source field, even when the new value serializes to the same text.
use super::{field_edits, Env, Expr, Program, Slot, Statement, D};
use std::collections::HashMap;

// Evaluate all replacement expressions before publishing any of them:
// {...item, a:item.b, b:item.a} must swap rather than copy the same field.
pub(super) fn spread(steps: &mut Vec<Statement>) {
    let Some(Statement::Return(Expr::Object(parts))) = steps.last() else {
        return;
    };
    let Some((None, Expr::Var(root))) = parts.first() else {
        return;
    };
    if !matches!(root.as_str(), "item" | "value")
        || parts.len() < 2
        || parts[1..]
            .iter()
            .any(|(k, _)| k.as_deref().and_then(field_edits::safe).is_none())
    {
        return;
    }
    let root = root.clone();
    let Some(Statement::Return(Expr::Object(parts))) = steps.pop() else {
        unreachable!()
    };
    let mut writes = Vec::new();
    for (i, (key, value)) in parts.into_iter().skip(1).enumerate() {
        let local = format!("@spread{i}");
        steps.push(Statement::Bind(local.clone(), value, false));
        writes.push(Statement::Put(root.clone(), key.unwrap(), Expr::Var(local)));
    }
    steps.extend(writes);
    steps.push(Statement::Return(Expr::Var(root)));
}

#[derive(Default)]
pub(super) struct Fields {
    pub names: Vec<String>,
    ids: HashMap<String, usize>,
    pub invalidate: Vec<Vec<usize>>,
}
impl Fields {
    pub fn find(&self, key: &str) -> Option<usize> {
        // The common one-to-four field case is cheaper than hashing.
        if self.names.len() <= 4 {
            self.names.iter().position(|k| k == key)
        } else {
            self.ids.get(key).copied()
        }
    }
    pub fn id(&mut self, key: &str) -> usize {
        if let Some(id) = self.find(key) {
            return id;
        }
        let n = self.names.len();
        self.names.push(key.to_string());
        self.ids.insert(key.to_string(), n);
        self.invalidate.push(vec![]);
        n
    }
    pub fn scan(&self, src: &str, slots: &mut Vec<Slot>) -> Option<()> {
        slots.resize_with(self.names.len(), Slot::default);
        field_edits::fields(src, |k, _, token| {
            if let Some(id) = self.find(k) {
                let offset = token.as_ptr() as usize - src.as_ptr() as usize;
                if slots[id]
                    .span
                    .replace(offset..offset + token.len())
                    .is_some()
                {
                    return None;
                }
            }
            Some(())
        })?;
        Some(())
    }
}

#[derive(Default)]
struct Pass {
    fields: Fields,
    uses: HashMap<(String, usize, bool), usize>,
    shared: HashMap<(String, usize, bool), usize>,
}
pub(super) fn visit(e: &mut Expr, f: &mut impl FnMut(&mut Expr)) {
    use Expr::*;
    match e {
        Call(_, r, args) => {
            if let Some(r) = r {
                f(r)
            }
            args.iter_mut().for_each(f);
        }
        Get(l, r) | Binary(_, l, r) => {
            f(l);
            f(r);
        }
        If(c, y, n) => {
            f(c);
            f(y);
            f(n);
        }
        Unary(_, v) => f(v),
        Array(v) | Template(v) => v.iter_mut().for_each(f),
        Object(fields) => fields.iter_mut().for_each(|(_, v)| f(v)),
        // A lambda has its own bindings and its body runs N times.
        Lambda(..) | Literal(_) | Big(_) | Var(_) | Field(..) | Memo(..) | Fold(_) | Regex(..) => {}
    }
}
fn each(steps: &mut [Statement], mut f: impl FnMut(&mut Expr)) {
    for step in steps {
        use Statement::*;
        match step {
            Try(_) | Catch(_) | CatchJson(_) | EndTry | Delete(..) | Throw => {}
            Evaluate(v) | ThrowIf(v) | Bind(_, v, _) | Set(_, v) | Put(_, _, v) | Return(v) => f(v),
            Early(c, v) => {
                f(c);
                f(v);
            }
        }
    }
}
// Captures can make an otherwise length-independent plan require a prepass.
pub(super) fn needs_length(steps: &mut [Statement]) -> bool {
    fn reads(e: &mut Expr) -> bool {
        match e {
            Expr::Var(name) => name == "length",
            Expr::Lambda(_, body) | Expr::Memo(_, body) => reads(body),
            _ => {
                let mut found = false;
                visit(e, &mut |child| found |= reads(child));
                found
            }
        }
    }
    let mut found = false;
    each(steps, |e| found |= reads(e));
    found
}
fn conversion(e: &Expr) -> Option<(String, usize, bool)> {
    let Expr::Call(name, None, args) = e else {
        return None;
    };
    let [Expr::Field(root, id)] = args.as_slice() else {
        return None;
    };
    matches!(
        name.as_str(),
        "dayjs"
            | "dayjs.unix"
            | "new Date"
            | "Date.parse"
            | "JSON.parse"
            | "decimal"
            | "new Decimal"
            | "Decimal"
            | "BigDecimal"
            | "json.loads"
            | "json_decode_exact"
            | "Number"
            | "BigInt"
    )
    .then(|| (name.clone(), *id, *root))
}
impl Pass {
    fn collect(&mut self, e: &mut Expr, in_loop: bool) {
        use Expr::*;
        if let Get(x, k) = e {
            if let (Var(root), Literal(s)) = (x.as_ref(), k.as_ref()) {
                if matches!(root.as_str(), "item" | "value") {
                    if let Ok(name) = serde_json::from_str::<String>(s) {
                        *e = Field(root == "item", self.fields.id(&name));
                        return;
                    }
                }
            }
        }
        if let Lambda(_, body) = e {
            // Parameter names exclude item/value. Only root-based reads can
            // be shared between iterations, and only after first use.
            self.collect(body, true);
            return;
        }
        visit(e, &mut |inner| self.collect(inner, in_loop));
        if let Some(k) = conversion(e) {
            *self.uses.entry(k).or_default() += if in_loop { 2 } else { 1 };
        }
    }

    fn optimize(&self, e: &mut Expr, plan: &Program, budget: &mut usize) {
        if let Some(slot) = conversion(e).and_then(|key| self.shared.get(&key)) {
            let body = std::mem::replace(e, Expr::Var(String::new()));
            *e = Expr::Memo(*slot, Box::new(body));
            return;
        }
        if let Expr::Lambda(_, body) = e {
            self.optimize(body, plan, budget);
            return;
        }
        if matches!(e, Expr::Field(..) | Expr::Var(_) | Expr::Regex(..)) {
            return;
        }
        let mut pure = true;
        visit(e, &mut |inner| {
            self.optimize(inner, plan, budget);
            pure &= matches!(inner, Expr::Fold(_));
        });
        // Only the selected branch executes. Leave non-JS truth rules to
        // the dialect evaluator and never move a fallible call before a guard.
        if let Expr::If(cond, yes, no) = e {
            if matches!(plan.lang.as_str(), "javascript" | "typescript") {
                if let Expr::Fold(d) = cond.as_ref() {
                    if let Some(b) = d.truth() {
                        *e = *std::mem::replace(
                            if b { yes } else { no },
                            Box::new(Expr::Var(String::new())),
                        );
                        return;
                    }
                }
            }
        }
        // Restrict folding to immutable literals and deterministic scalar
        // operators. Keep callbacks, container identity and clock reads dynamic.
        if !pure || *budget == 0 {
            return;
        }
        match e {
            Expr::Literal(_)
            | Expr::Big(_)
            | Expr::Binary(..)
            | Expr::Unary(..)
            | Expr::Template(_) => {}
            Expr::Call(name, None, args)
                if args.len() == 1
                    && matches!(
                        name.as_str(),
                        "decimal"
                            | "Decimal"
                            | "BigDecimal"
                            | "new Decimal"
                            | "BigInt"
                            | "Number"
                            | "String"
                            | "dayjs"
                            | "new Date"
                            | "Date.parse"
                    ) => {}
            _ => return,
        }
        let value = Env::empty(plan).eval(e);
        if let Some(d) = value {
            let size = d.json().map_or(16, str::len);
            if size <= 4096 && size <= *budget && !matches!(d, D::Missing) {
                *budget -= size;
                *e = Expr::Fold(d);
            }
        }
    }
}
fn formats(plan: &mut Program, e: &mut Expr) {
    if plan.formats.len() >= 16 {
        return;
    }
    if let Expr::Call(name, Some(_), args) = e {
        if name == "format" {
            let key = match args.as_slice() {
                [] => Some(""),
                [Expr::Fold(x)] => x.json(),
                _ => None,
            };
            if let Some(key) = key {
                let pattern = if key.is_empty() {
                    super::dates::Pattern::compile(None)
                } else {
                    serde_json::from_str::<String>(key)
                        .ok()
                        .and_then(|s| super::dates::Pattern::compile(Some(&s)))
                };
                if let Some(pattern) = pattern {
                    plan.formats.insert(key.into(), pattern);
                }
            }
        }
    }
    visit(e, &mut |child| formats(plan, child));
}
pub(super) fn lower(plan: &mut Program) {
    let mut steps = std::mem::take(&mut plan.steps);
    let mut pass = Pass {
        fields: std::mem::take(&mut plan.fields),
        ..Pass::default()
    };
    each(&mut steps, |e| pass.collect(e, false));
    for (key, count) in pass.uses.drain() {
        if count > 1 {
            let slot = pass.shared.len();
            pass.fields.invalidate[key.1].push(slot);
            pass.shared.insert(key, slot);
        }
    }
    let mut budget = 64 << 10;
    each(&mut steps, |e| pass.optimize(e, plan, &mut budget));
    if matches!(plan.lang.as_str(), "javascript" | "typescript") {
        each(&mut steps, |e| formats(plan, e));
    }
    plan.fields = pass.fields;
    plan.memo_count = pass.shared.len();
    plan.steps = steps;
}

#[cfg(test)]
mod tests {
    use super::super::compile;
    use super::*;

    #[test]
    fn spread_evaluates_all_reads_before_replacing_fields() {
        let plan = compile(
            "javascript",
            "return {...item,price:item.qty,qty:item.price,units:2}",
            "UTC",
            false,
        )
        .unwrap();
        assert_eq!(
            plan.result(
                r#"{"id":12345678901234567890,"qty":1,"price":49}"#,
                None,
                0,
                1
            )
            .as_deref(),
            Some(r#"{"id":12345678901234567890,"qty":49,"price":1,"units":2}"#)
        );
        assert!(plan.result(r#"{"qty":2}"#, None, 0, 1).is_none());
    }

    #[test]
    fn repeated_conversions_use_per_row_slots_and_refresh_after_writes() {
        let plan = compile(
            "javascript",
            r#"const cents=decimal(10*10)
item.cost=decimal(item.price).div(cents)
item.twice=decimal(item.price).times(2)
item.price=item.price+1
item.last=decimal(item.price).toString()
return item"#,
            "UTC",
            false,
        )
        .unwrap();
        assert!(
            matches!(&plan.steps[0],Statement::Bind(_,Expr::Fold(D::Decimal(s)),_) if s=="100")
        );
        assert_eq!(plan.memo_count, 1);
        assert_eq!(
            plan.result(r#"{"price":25}"#, None, 0, 2).unwrap(),
            r#"{"price":26,"cost":0.25,"twice":50,"last":"26"}"#
        );
        assert_eq!(
            plan.result(r#"{"price":75}"#, None, 1, 2).unwrap(),
            r#"{"price":76,"cost":0.75,"twice":150,"last":"76"}"#
        );
    }

    #[test]
    fn parse_chains_and_aliases_are_read_lazily() {
        for (code, expected) in [
            ("return JSON.parse(item.p).length", "2"),
            ("return JSON.parse(item.p)[0].name", r#""A""#),
            ("const p=JSON.parse(item.p); item.names=p.map(x=>x.name).join(','); return item.names",r#""A,B""#),
            ("return JSON.parse(item.p)[0].name + JSON.parse(item.p)[1].name",r#""AB""#),
        ] {
            let plan=compile("typescript",code,"UTC",false).unwrap();
            assert_eq!(plan.result(r#"{"p":"[{\"name\":\"A\"},{\"name\":\"B\"}]"}"#,None,0,1).as_deref(),Some(expected),"{code}");
            assert!(plan.result(r#"{"p":"bad"}"#,None,0,1).is_none());
        }
        let plan = compile(
            "javascript",
            "return item.ok ? JSON.parse(item.x).p + JSON.parse(item.x).q : 42",
            "UTC",
            false,
        )
        .unwrap();
        assert_eq!(plan.memo_count, 1);
        assert_eq!(
            plan.result(r#"{"ok":false,"x":"bad"}"#, None, 0, 1)
                .as_deref(),
            Some("42")
        );
    }

    #[test]
    fn six_languages_read_the_latest_write_and_keep_ids_exact() {
        let js="item.quantity += index\nitem.amount=item.quantity+2\nreturn [item.order_id,index,item.quantity,item.amount]";
        for (lang,code) in [
            ("javascript",js),("typescript",js),
            ("php","$item->quantity=$item->quantity+$index;\n$item->amount=$item->quantity+2;\nreturn [$item->order_id,$index,$item->quantity,$item->amount];"),
            ("lua","item.quantity=item.quantity+index\nitem.amount=item.quantity+2\nreturn {item.order_id,index,item.quantity,item.amount}"),
            ("ruby","item['quantity']=item['quantity']+index\nitem['amount']=item['quantity']+2\nreturn [item['order_id'],index,item['quantity'],item['amount']]"),
            ("python","item['quantity']=item['quantity']+index\nitem['amount']=item['quantity']+2\nreturn [item['order_id'],index,item['quantity'],item['amount']]"),
        ] {
            let plan=compile(lang,code,"UTC",false).expect(lang);
            assert_eq!(plan.fields.names.len(),3);
            assert_eq!(plan.result(r#"{"order_id":"9007199254740993","quantity":1,"amount":99}"#,None,42,50).as_deref(),Some(r#"["9007199254740993",42,43,45]"#),"{lang}");
            assert!(plan.result(r#"{"order_id":"missing quantity"}"#,None,42,50).is_none(),"{lang}");
        }
    }
}

#[cfg(test)]
mod loop_tests {
    use super::super::compile;
    use super::*;

    #[test]
    fn js_bounded_reductions_and_return_only_switch() {
        for lang in ["javascript", "typescript"] {
            for (code,expect) in [
                ("let n=0;for(const x of item.rows)n++;return n","3"),
                ("let n=0;for(let i=0;i<item.rows.length;i /* ok */ ++) n \t++;return n","3"),
                ("let total=1;for(const x of item.rows){total+=x.n;}return total","7"),
                ("let total=1;for(let i=0; i < item.rows.length; i++) {total+=item.rows[i].n+i} return total","10"),
                ("switch(item.flag){case '1': return 3; case 1:return 5;default:return 0}","5"),
                ("switch(item.flag){case '1': return 3;}return 9","9"),
                ("return item.rows.filter((x,i)=>x.n>1).map((x,i)=>x.n+i)","[2,4]"),
                ("return item.rows.filter(x=>x.n>1).reduce((s,x,i)=>s+x.n+i,0)","6"),
                ("return item.rows.map(x=>x.n).reduce((s,x,i)=>s+x+i,0)","9"),
                ("return item.rows.map(x=>x.n).map(x=>x*2)","[2,4,6]"),
                ("return [decimal('-1.235').abs().toDP(2).toString(),decimal('1.0').isInteger(),decimal('0.12').dp()]",r#"["1.24",true,2]"#),
                ("return [dayjs(0).get('year'),dayjs(42).clone().toDate().getTime()]","[1970,42]"),
            ] {
                let p=compile(lang,code,"UTC",false).unwrap_or_else(||panic!("compile {code}"));
                assert_eq!(p.result(r#"{"rows":[{"n":1},{"n":2},{"n":3}],"flag":1}"#,None,0,1).as_deref(),Some(expect),"{code}");
            }
            for code in [
                "let n=0; for(const x of item.rows){ n+=x; break; } return n",
                "let n=0; for(const x of x) n+=x; return n",
                "let n=0; for(let i=1;i<item.rows.length;i++) n+=i; return n",
                "let n=0; for(let i=0;i<item.rows.length;i--) n+=i; return n",
                "let n=0; for(let i=0;i<item.rows.length;i\n++) n+=1; return n",
                "let n=0; for(let i=0;i<item.rows.length;i/*\r\n*/++) n+=1; return n",
                "let n=0; for(const x of item.rows) n\r++; return n",
                "let n=0; n/*\n*/++; return n",
                "switch(item.flag){case 'x': case 'y': return 1; default:return 0;}",
                "switch(item.flag){case 1: break;default:return 0;} return 9",
            ] {
                assert!(compile(lang, code, "UTC", false).is_none(), "{code}")
            }
        }
    }

    #[test]
    fn callback_hoisting_is_lazy_and_invalidated() {
        let code="const xs=item.rows.map(x=>x+Number(item.a)); item.a=4; return [xs,item.rows.map(x=>x+Number(item.a))]";
        let plan = compile("javascript", code, "UTC", false).unwrap();
        assert_eq!(plan.memo_count, 1);
        assert_eq!(
            plan.result(r#"{"rows":[1,2],"a":"3"}"#, None, 0, 1)
                .as_deref(),
            Some("[[4,5],[5,6]]")
        );
        assert_eq!(
            plan.result(r#"{"rows":[]}"#, None, 0, 1).as_deref(),
            Some("[[],[]]")
        );
        let fold = compile(
            "typescript",
            "return true ? index : item.bad.x",
            "UTC",
            false,
        )
        .unwrap();
        assert!(matches!(&fold.steps[0],Statement::Return(Expr::Var(name)) if name=="index"));
    }
}
