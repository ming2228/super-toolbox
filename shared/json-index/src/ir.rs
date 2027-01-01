//! Small typed execution plan shared by native and WASM. A row is speculative:
//! failure discards all its writes and delegates the original script. Never
//! share mutable script state across rows or coerce unknown values to null.
use super::{field_edits, parse_field, serialize};
use crate::{ir_dates as dates, ir_functions, stream::MAX_BYTES};
use serde_json::{value::RawValue, Value as Json};
use std::{fmt::Write, sync::Arc};
#[path = "ir_arrays.rs"]
mod arrays;
#[path = "ir_exceptions.rs"]
mod exceptions;
#[path = "ir_ops.rs"]
mod ops;
#[path = "ir_opt.rs"]
mod opt;
#[path = "ir_parse.rs"]
mod parser;
#[path = "ir_vm.rs"]
mod vm;
pub(crate) use parser::compile;
#[cfg(target_arch = "wasm32")]
pub(crate) use parser::{CAUGHT_NAME, FAILURE_LINE, LIMIT_HIT};

const SAFE: f64 = 9007199254740991.;
const MAX_ITEMS: usize = 65536;
enum Statement {
    Bind(String, Expr, bool),
    Set(String, Expr),
    Put(String, String, Expr),
    Try(usize),
    Throw,
    ThrowIf(Expr),
    Evaluate(Expr),
    Catch(usize),
    CatchJson(usize),
    EndTry,
    Delete(String, String),
    Early(Expr, Expr),
    Return(Expr),
}
enum Expr {
    Field(bool, usize),
    Memo(usize, Box<Expr>),
    Fold(D),
    Literal(String),
    Big(String),
    Var(String),
    Get(Box<Expr>, Box<Expr>),
    Call(String, Option<Box<Expr>>, Vec<Expr>),
    Unary(String, Box<Expr>),
    Binary(String, Box<Expr>, Box<Expr>),
    If(Box<Expr>, Box<Expr>, Box<Expr>),
    Array(Vec<Expr>),
    Object(Vec<(Option<String>, Expr)>),
    Template(Vec<Expr>),
    Lambda(Vec<String>, Box<Expr>),
    Regex(String, String),
}
impl Expr {
    fn text(s: &str) -> Self {
        Self::Literal(serde_json::to_string(s).unwrap())
    }
    fn call(
        name: String,
        receiver: Option<Box<Self>>,
        args: Vec<Self>,
        lang: &str,
    ) -> Option<Self> {
        let js = matches!(lang, "javascript" | "typescript");
        if args.len() > 32 {
            return None;
        }
        if js {
            if name == "new Date" && args.len() != 1 {
                return None;
            }
            if name == "JSON.stringify"
                && !matches!(
                    args.as_slice(),
                    [_] | [_, Self::Literal(_), Self::Literal(_)]
                )
            {
                return None;
            }
            if name == "JSON.parse" && args.len() != 1 {
                return None;
            }
            if receiver.is_none()
                && !matches!(
                    name.as_str(),
                    "new Date"
                        | "new Decimal"
                        | "decimal"
                        | "Decimal"
                        | "Date.parse"
                        | "dayjs"
                        | "dayjs.unix"
                        | "Number"
                        | "String"
                        | "Boolean"
                        | "BigInt"
                        | "parseInt"
                        | "parseFloat"
                        | "JSON.parse"
                        | "JSON.stringify"
                        | "Object.keys"
                        | "Object.entries"
                        | "Object.values"
                        | "Array.isArray"
                        | "Decimal.sum"
                        | "Decimal.max"
                        | "Decimal.min"
                        | "Decimal.isDecimal"
                )
                && !name.starts_with("Math.")
                && !name.starts_with("Number.")
            {
                return None;
            }
        } else if matches!(
            name.as_str(),
            "JSON.stringify" | "new Date" | "dayjs" | "Decimal.isDecimal" | "BigInt"
        ) {
            return None;
        }
        Some(Self::Call(name, receiver, args))
    }
}

#[derive(Clone, Debug)]
enum D {
    // Raw JSON keeps object order and the exact number spelling even when
    // the server's serde_json is compiled without arbitrary_precision.
    Raw(Arc<str>),
    // Canonical signed integers up to 15 digits are exact in every f64.
    Int(i64, [u8; 16], u8),
    Missing,
    Date(i64, bool),
    Decimal(String),
    Big(String),
}
impl D {
    fn raw(v: &str) -> Self {
        if v.len() <= 15 && matches!(v.as_bytes().first(), Some(b'-' | b'0'..=b'9')) && v != "-0" {
            if let Ok(n) = v.parse::<i64>() {
                let mut bytes = [0; 16];
                bytes[..v.len()].copy_from_slice(v.as_bytes());
                return Self::Int(n, bytes, v.len() as u8);
            }
        }
        Self::Raw(v.into())
    }
    fn text(s: &str) -> Self {
        Self::raw(&serde_json::to_string(s).unwrap())
    }
    fn boolean(b: bool) -> Self {
        Self::raw(if b { "true" } else { "false" })
    }
    fn int(i: i64) -> Self {
        if i.unsigned_abs() >= 1_000_000_000_000_000 {
            return Self::raw(&i.to_string());
        }
        let mut bytes = [0; 16];
        let mut target = &mut bytes[..];
        std::io::Write::write_fmt(&mut target, format_args!("{i}")).unwrap();
        let len = 16 - target.len();
        Self::Int(i, bytes, len as u8)
    }
    fn numeric(n: f64) -> Option<Self> {
        if !n.is_finite()
            || n.abs() > SAFE
            || n != 0. && n.abs() < 1e-6
            || n == 0. && n.is_sign_negative()
        {
            return None;
        }
        if n.fract() == 0. {
            return Some(Self::int(n as i64));
        }
        Some(Self::raw(&n.to_string()))
    }
    fn json(&self) -> Option<&str> {
        match self {
            Self::Raw(v) => Some(v),
            Self::Int(_, bytes, len) => std::str::from_utf8(&bytes[..*len as usize]).ok(),
            Self::Big(v) | Self::Decimal(v) => Some(v),
            _ => None,
        }
    }
    // JSON serialization loses undefined properties and the runtime
    // types of BigInt and Decimal. Only allow that at the output boundary.
    fn can_pack(&self, output: bool, lang: &str) -> bool {
        output
            || !matches!(lang, "javascript" | "typescript")
            || matches!(self, Self::Raw(_) | Self::Int(..))
    }
    fn string(&self) -> Option<String> {
        serde_json::from_str(self.json()?).ok()
    }
    fn property_key(&self, lang: &str) -> Option<String> {
        // Number-to-string for tiny fractions or a Decimal can differ from
        // ECMAScript ToPropertyKey. Replaying is safer than reading a sibling.
        if matches!(lang, "javascript" | "typescript") {
            match self {
                Self::Decimal(_) => return None,
                Self::Raw(v)
                    if v.starts_with(|c: char| c == '-' || c.is_ascii_digit())
                        && v.contains(['.', 'e', 'E']) =>
                {
                    return None
                }
                _ => {}
            }
        }
        self.plain()
    }
    fn plain(&self) -> Option<String> {
        match self {
            Self::Big(s) | Self::Decimal(s) => Some(s.clone()),
            Self::Missing => Some("undefined".into()),
            Self::Raw(v) if v.starts_with('"') => self.string(),
            Self::Raw(v) if matches!(v.as_ref(), "true" | "false" | "null") => Some(v.to_string()),
            _ => {
                // Tiny JS numbers use exponent notation even in interpolated
                // keys. Never silently choose a differently named sibling.
                let n = self.num()?;
                (n == 0. || n.abs() >= 1e-6).then(|| n.to_string())
            }
        }
    }
    fn num(&self) -> Option<f64> {
        if let Self::Int(i, ..) = self {
            return Some(*i as f64);
        }
        let Self::Raw(s) = self else { return None };
        let n = s.parse::<f64>().ok()?;
        if !n.is_finite()
            || n.abs() > SAFE
            || (s.len() > 16 && n.to_string() != s.as_ref())
            || s.contains(['e', 'E'])
            || s.starts_with("-0") && n == 0.
        {
            return None;
        }
        Some(n)
    }
    fn truth(&self) -> Option<bool> {
        match self {
            Self::Int(i, ..) => Some(*i != 0),
            Self::Missing => Some(false),
            Self::Date(..) | Self::Decimal(_) => Some(true),
            Self::Big(n) => Some(n != "0"),
            Self::Raw(s) => match s.as_ref() {
                "false" | "null" | "\"\"" => Some(false),
                "true" => Some(true),
                _ if s.starts_with(['[', '{', '"']) => Some(true),
                _ => Some(self.num()? != 0.),
            },
        }
    }
    fn ty(&self) -> Option<&'static str> {
        Some(match self {
            Self::Int(..) => "number",
            Self::Missing => "undefined",
            Self::Date(..) | Self::Decimal(_) => "object",
            Self::Big(_) => "bigint",
            Self::Raw(s) => match s.as_bytes().first()? {
                b'"' => "string",
                b'{' | b'[' | b'n' => "object",
                b't' | b'f' => "boolean",
                _ if !s.contains(['.', 'e', 'E']) && s.parse::<f64>().ok()?.abs() > SAFE => {
                    "bigint"
                }
                _ => {
                    self.num()?;
                    "number"
                }
            },
        })
    }
    fn value(&self) -> Option<Json> {
        if let Self::Int(i, ..) = self {
            return Some(Json::from(*i));
        }
        let Self::Raw(s) = self else { return None };
        if !s.starts_with(['[', '{', '"', 't', 'f', 'n']) {
            self.num()?;
        }
        // Do not let an array helper round high precision JSON numbers or
        // reorder nested objects while materializing ordinary JSON.
        if s.starts_with('[') {
            for part in array(s)? {
                let t = part.get();
                if t.starts_with(['[', '{']) {
                    return None;
                }
                if !t.starts_with(['"', 't', 'f', 'n']) {
                    Self::raw(t).num()?;
                }
            }
        }
        if s.starts_with('{') {
            return None;
        }
        serde_json::from_str(s).ok()
    }
}

fn array(s: &str) -> Option<Vec<&RawValue>> {
    if !s.starts_with('[')
        || s.len() > MAX_BYTES
        || (s.len() > 2 * MAX_ITEMS
            && s.bytes().filter(|&b| b == b',').take(MAX_ITEMS).count() == MAX_ITEMS)
    {
        return None;
    }
    let items = serde_json::from_str::<Vec<&RawValue>>(s).ok()?;
    (items.len() <= MAX_ITEMS).then_some(items)
}
fn literal(j: Json) -> Option<D> {
    if let Json::Number(n) = j {
        return D::numeric(n.as_f64()?);
    }
    Some(D::raw(&serde_json::to_string(&j).ok()?))
}
fn access(v: &D, k: &D, lang: &str) -> Option<D> {
    let raw = v.json()?;
    let key = k.property_key(lang)?;
    if raw.starts_with('{') {
        if !matches!(lang, "javascript" | "typescript") && !k.json()?.starts_with('"') {
            return None;
        }
        let mut val = None;
        field_edits::fields(raw, |name, _, value| {
            if name == key {
                val = Some(D::raw(value))
            }
            Some(())
        })?;
        return val.or_else(|| {
            if matches!(lang, "javascript" | "typescript") && field_edits::safe(&key).is_some() {
                Some(D::Missing)
            } else {
                None
            }
        });
    }
    if matches!(lang, "javascript" | "typescript") && key == "length" {
        if raw.starts_with('"') {
            return Some(D::int(v.string()?.encode_utf16().count() as i64));
        }
        return Some(D::int(array(raw)?.len() as i64));
    }
    let i = key.parse::<usize>().ok()?;
    if i.to_string() != key
        || k.json()?.starts_with('"') && !matches!(lang, "javascript" | "typescript")
    {
        return None;
    }
    let i = if lang == "lua" { i.checked_sub(1)? } else { i };
    Some(D::raw(array(raw)?.get(i)?.get()))
}

// Keep original spans and typed updates separate. Reading a Decimal after
// assignment must not turn it into a JS Number before the final serialization.
#[derive(Default)]
struct Slot {
    span: Option<std::ops::Range<usize>>,
    value: Option<D>,
    dirty: bool,
    order: usize,
}

fn finish_edits(raw: &str, slots: &[Slot], names: &[String], out: &mut Vec<u8>) -> Option<()> {
    // First replace existing values in source order, then append new keys in
    // assignment order. Names are restricted to safe static identifiers.
    let start = out.len();
    let mut changed: Vec<_> = slots.iter().enumerate().filter(|(_, s)| s.dirty).collect();
    changed
        .sort_unstable_by_key(|(_, s)| (s.span.as_ref().map_or(usize::MAX, |r| r.start), s.order));
    if changed
        .iter()
        .any(|(_, s)| matches!(s.value, Some(D::Missing)))
    {
        // Rebuild separators only when a field was actually removed.
        out.push(b'{');
        let mut comma = false;
        field_edits::fields(raw, |name, quoted, original| {
            let value = match names.iter().position(|k| k == name).map(|i| &slots[i]) {
                Some(slot) if slot.dirty => match slot.value.as_ref()? {
                    D::Missing => return Some(()),
                    v => v.json()?,
                },
                _ => original,
            };
            if comma {
                out.push(b',')
            }
            comma = true;
            out.extend_from_slice(quoted.as_bytes());
            out.push(b':');
            out.extend_from_slice(value.as_bytes());
            (out.len() - start <= MAX_BYTES).then_some(())
        })?;
        for (id, slot) in changed {
            if slot.span.is_some() || matches!(slot.value, Some(D::Missing)) {
                continue;
            }
            if comma {
                out.push(b',')
            }
            comma = true;
            out.push(b'"');
            out.extend_from_slice(names[id].as_bytes());
            out.extend_from_slice(b"\":");
            out.extend_from_slice(slot.value.as_ref()?.json()?.as_bytes());
            if out.len() - start > MAX_BYTES {
                return None;
            }
        }
        out.push(b'}');
        return (out.len() - start <= MAX_BYTES).then_some(());
    }
    let mut pos = 0;
    let mut empty = raw[1..raw.len() - 1].trim().is_empty();
    for (id, slot) in changed {
        if let Some(range) = &slot.span {
            out.extend_from_slice(&raw.as_bytes()[pos..range.start]);
            pos = range.end;
        } else {
            out.extend_from_slice(&raw.as_bytes()[pos..raw.len() - 1]);
            pos = raw.len() - 1;
            if !empty {
                out.push(b',');
            }
            empty = false;
            out.push(b'"');
            out.extend_from_slice(names[id].as_bytes());
            out.extend_from_slice(b"\":");
        }
        out.extend_from_slice(slot.value.as_ref()?.json()?.as_bytes());
        if out.len() - start > MAX_BYTES {
            return None;
        }
    }
    out.extend_from_slice(&raw.as_bytes()[pos..]);
    (out.len() - start <= MAX_BYTES).then_some(())
}

pub(crate) struct Program {
    // Exception destination and number of live locals on handler entry.
    jumps: Vec<(usize, usize)>,
    fields: opt::Fields,
    writes: bool,
    needs_length: bool,
    memo_count: usize,
    steps: Vec<Statement>,
    lang: String,
    tz: String,
    constant: Option<Vec<u8>>,
    code: Option<vm::Code>,
    formats: std::collections::HashMap<String, dates::Pattern>,
    scratch: std::sync::Mutex<vm::Scratch>,
}
impl Program {
    pub(crate) fn execution_stats(&self) -> (usize, usize, bool) {
        let compiled = self.code.is_some();
        let Ok(scratch) = self.scratch.lock() else {
            return (0, 0, compiled);
        };
        (scratch.cache.hits, scratch.cache.lookups, compiled)
    }

    pub(crate) fn needs_length(&self) -> bool {
        self.needs_length
    }

    fn new(lang: &str, tz: &str, mut steps: Vec<Statement>, readonly: bool) -> Option<Self> {
        use Statement::*;
        if !readonly && matches!(lang, "javascript" | "typescript") {
            opt::spread(&mut steps);
        }
        if matches!(steps.as_slice(), [Return(Expr::Var(name))] if !matches!(name.as_str(),"item"|"value"|"index"|"key"|"length"))
            || !matches!(lang, "javascript" | "typescript")
                && matches!(steps.as_slice(), [Return(Expr::Get(x,k))] if matches!(x.as_ref(),Expr::Var(_)) && !matches!(k.as_ref(),Expr::Literal(_)))
        {
            return None;
        }
        if readonly && steps.iter().any(|s| matches!(s, Put(..) | Delete(..))) {
            return None;
        }
        let mut fields = opt::Fields::default();
        for step in &steps {
            if let Delete(_, key) = step {
                fields.id(key);
            } else if let Put(_, key, rhs) = step {
                if matches!(rhs, Expr::Var(n) if n == "undefined") {
                    return None;
                }
                fields.id(key);
            }
        }
        let writes = !fields.names.is_empty();
        let mut names = Vec::new();
        for step in &steps {
            if let Bind(k, _, mutable) = step {
                if names.iter().any(|(n, _)| n == &k)
                    || matches!(
                        k.as_str(),
                        "decimal"
                            | "dayjs"
                            | "parseInt"
                            | "parseFloat"
                            | "BigInt"
                            | "Math"
                            | "json"
                            | "string"
                            | "table"
                            | "utf8"
                            | "math"
                    )
                {
                    return None;
                }
                names.push((k, *mutable))
            }
            if let Set(k, _) = step {
                if !names.contains(&(k, true)) {
                    return None;
                }
            }
        }
        // Resolve all jumps once. A row never allocates a handler stack.
        let mut jumps = Vec::new();
        if steps.iter().any(|s| matches!(s, Try(_))) {
            let mut frames = Vec::new();
            let mut active = (0, 0);
            let mut locals = 0;
            for (pc, s) in steps.iter().enumerate() {
                let mut jump = active;
                match s {
                    Try(catch) => {
                        if *catch <= pc
                            || !matches!(steps.get(*catch), Some(Catch(_) | CatchJson(_)))
                        {
                            return None;
                        }
                        frames.push((active, locals));
                        active = (*catch, locals);
                    }
                    Catch(end) | CatchJson(end) => {
                        if active.0 != pc || *end <= pc || !matches!(steps.get(*end), Some(EndTry))
                        {
                            return None;
                        }
                        (active, locals) = *frames.last()?;
                        jump = (0, locals);
                    }
                    EndTry => {
                        (active, locals) = frames.pop()?;
                        jump = (0, locals);
                    }
                    Bind(..) => locals += 1,
                    _ => {}
                }
                jumps.push(jump);
            }
            if !frames.is_empty() {
                return None;
            }
        }
        let mut plan = Self {
            jumps,
            fields,
            writes,
            memo_count: 0,
            needs_length: opt::needs_length(&mut steps),
            steps,
            lang: lang.into(),
            tz: tz.into(),
            constant: None,
            code: None,
            formats: Default::default(),
            scratch: Default::default(),
        };
        opt::lower(&mut plan);
        if !plan.writes
            && plan.fields.names.is_empty()
            && !plan.steps.iter().any(|s| matches!(s, Try(_)))
        {
            let mut out = Vec::new();
            if plan.run(None, None, 0, 0, &mut out).is_some() && out.len() <= 4096 {
                plan.constant = Some(out);
            }
        }
        // Exclude speculative constant evaluation from runtime cache statistics.
        plan.scratch.get_mut().ok()?.cache = Default::default();
        plan.code = vm::Code::compile(&plan);
        Some(plan)
    }
    pub(crate) fn result(
        &self,
        raw: &str,
        key: Option<&str>,
        index: usize,
        length: usize,
    ) -> Option<String> {
        let mut out = Vec::new();
        self.append(raw, key, index, length, &mut out)?;
        String::from_utf8(out).ok()
    }
    pub(crate) fn append(
        &self,
        raw: &str,
        key: Option<&str>,
        index: usize,
        length: usize,
        out: &mut Vec<u8>,
    ) -> Option<()> {
        if let Some(v) = &self.constant {
            out.extend_from_slice(v);
            return Some(());
        }
        self.run(Some(raw), key, index, length, out)
    }
    fn run(
        &self,
        raw: Option<&str>,
        key: Option<&str>,
        index: usize,
        length: usize,
        out: &mut Vec<u8>,
    ) -> Option<()> {
        let mut scratch = self.scratch.lock().ok()?;
        let mut env = Env::empty(self);
        env.slots = std::mem::take(&mut scratch.slots);
        env.memo = std::mem::take(&mut scratch.memo);
        env.memo.resize(self.memo_count, None);
        env.cache = std::mem::take(&mut scratch.cache);
        let result = (|| {
            env.root = if key.is_some() { "value" } else { "item" };
            env.source = raw;
            env.key = key;
            env.index = index;
            env.length = length;
            if !self.fields.names.is_empty() {
                let src = raw?;
                if src.starts_with('{') {
                    self.fields.scan(src, &mut env.slots)?;
                } else if self.writes {
                    return None;
                }
            }
            if let Some(code) = &self.code {
                return code.run(&mut env, &mut scratch.regs, out);
            }
            env.interpret(out)
        })();
        env.slots.clear();
        env.memo.clear();
        scratch.regs.clear();
        scratch.slots = env.slots;
        scratch.memo = env.memo;
        scratch.cache = env.cache;
        result
    }
}
impl Env<'_> {
    fn interpret(&mut self, out: &mut Vec<u8>) -> Option<()> {
        let env = self;
        let plan = env.program;
        let mut pc = 0;
        while let Some(s) = plan.steps.get(pc) {
            #[cfg(any(target_arch = "wasm32", test))]
            crate::sample::step(pc);
            match s {
                Statement::Try(_) => {}
                Statement::Catch(end) | Statement::CatchJson(end) => {
                    env.vars.truncate(plan.jumps[pc].1);
                    pc = *end;
                }
                Statement::EndTry => env.vars.truncate(plan.jumps[pc].1),
                _ => {
                    let (catch, vars) = plan.jumps.get(pc).copied().unwrap_or_default();
                    env.guarded = catch != 0;
                    match env.execute(s, pc, out) {
                        Some(true) => return Some(()),
                        Some(false) => {}
                        None => {
                            // Only positive proof of a language exception allows
                            // a jump. Unknown values and resource limits replay.
                            let _reason = env.thrown.take()?;
                            if catch == 0 {
                                return None;
                            }
                            // A typed JSON handler must never absorb a different
                            // error (e.g. KeyError while evaluating its input).
                            if matches!(plan.steps[catch], Statement::CatchJson(_))
                                && !env.invalid_json
                            {
                                return None;
                            }
                            env.invalid_json = false;
                            env.vars.truncate(vars);
                            #[cfg(any(target_arch = "wasm32", test))]
                            crate::sample::caught(_reason);
                            pc = catch;
                        }
                    }
                }
            }
            pc += 1;
        }
        None
    }
}
struct Env<'a> {
    guarded: bool,
    thrown: Option<&'static str>,
    invalid_json: bool,
    slots: Vec<Slot>,
    memo: Vec<Option<D>>,
    cache: vm::Cache,
    program: &'a Program,
    vars: Vec<(&'a str, D)>,
    root: &'static str,
    source: Option<&'a str>,
    key: Option<&'a str>,
    index: usize,
    length: usize,
    fuel: usize,
    bytes: usize,
}
impl<'a> Env<'a> {
    fn empty(program: &'a Program) -> Self {
        Self {
            program,
            guarded: false,
            thrown: None,
            invalid_json: false,
            slots: vec![],
            memo: vec![],
            cache: Default::default(),
            vars: vec![],
            root: "item",
            source: None,
            key: None,
            index: 0,
            length: 0,
            fuel: 8192,
            bytes: 32 << 20,
        }
    }
    fn execute(&mut self, s: &'a Statement, pc: usize, out: &mut Vec<u8>) -> Option<bool> {
        use Statement::*;
        match s {
            Throw => {
                self.thrown = Some("脚本显式抛出异常");
                return None;
            }
            ThrowIf(test) => {
                if self.eval(test)?.truth()? {
                    self.thrown = Some("脚本显式抛出异常");
                    return None;
                }
            }
            Evaluate(x) => {
                self.eval(x)?;
            }
            Return(x) => {
                self.emit(x, out)?;
                return Some(true);
            }
            Early(c, x) => {
                if self.eval(c)?.truth()? {
                    self.emit(x, out)?;
                    return Some(true);
                }
            }
            Bind(k, x, _) => {
                let v = self.eval(x)?;
                self.vars.push((k, v));
            }
            Set(k, x) => {
                let v = self.eval(x)?;
                self.vars.iter_mut().rev().find(|(name, _)| *name == k)?.1 = v;
            }
            Put(name, k, _) | Delete(name, k) => {
                if name != self.root {
                    return None;
                }
                let id = self.program.fields.find(k)?;
                let v = if let Put(_, _, x) = s {
                    let v = self.eval(x)?;
                    v.json()?;
                    v
                } else {
                    D::Missing
                };
                self.store(id, pc, v)?;
            }
            _ => return None,
        }
        Some(false)
    }
    fn store(&mut self, id: usize, pc: usize, v: D) -> Option<()> {
        let slot = self.slots.get_mut(id)?;
        // Re-inserting a deleted key changes enumeration order.
        if matches!(slot.value, Some(D::Missing)) && slot.dirty && !matches!(v, D::Missing) {
            return None;
        }
        if !slot.dirty {
            slot.order = pc;
        }
        slot.value = Some(v);
        slot.dirty = true;
        for &m in &self.program.fields.invalidate[id] {
            self.memo[m] = None;
        }
        Some(())
    }
    fn emit(&mut self, e: &'a Expr, out: &mut Vec<u8>) -> Option<()> {
        if self.program.writes && matches!(e,Expr::Var(k) if k==self.root) {
            return finish_edits(self.source?, &self.slots, &self.program.fields.names, out);
        }
        out.extend_from_slice(self.eval_as(e, true)?.json()?.as_bytes());
        Some(())
    }
    fn field(&mut self, id: usize) -> Option<D> {
        let src = self.source?;
        let name = &self.program.fields.names[id];
        if self.slots.is_empty() {
            return access(&D::raw(src), &D::text(name), &self.program.lang);
        }
        let slot = self.slots.get_mut(id)?;
        if let Some(v) = &slot.value {
            if matches!(v, D::Missing)
                && !matches!(self.program.lang.as_str(), "javascript" | "typescript")
            {
                return None;
            }
            return Some(v.clone());
        }
        if let Some(span) = &slot.span {
            let v = D::raw(&src[span.clone()]);
            slot.value = Some(v.clone());
            Some(v)
        } else if matches!(self.program.lang.as_str(), "javascript" | "typescript")
            && field_edits::safe(name).is_some()
        {
            Some(D::Missing)
        } else {
            if self.guarded && self.program.lang == "python" {
                self.thrown = Some("读取的字典键不存在");
            }
            None
        }
    }

    fn eval(&mut self, e: &'a Expr) -> Option<D> {
        self.eval_as(e, false)
    }
    fn eval_as(&mut self, e: &'a Expr, output: bool) -> Option<D> {
        self.fuel = self.fuel.checked_sub(1)?;
        let Some(d) = self.inner(e, output) else {
            #[cfg(any(target_arch = "wasm32", test))]
            if let Some(reason) = self.thrown {
                crate::sample::fail(reason);
                return None;
            }
            #[cfg(any(target_arch = "wasm32", test))]
            match e {
                Expr::Field(..) => crate::sample::fail("字段不存在或当前成员类型不支持该字段"),
                Expr::Call(name, ..)
                    if matches!(
                        name.as_str(),
                        "JSON.parse" | "json.loads" | "json_decode_exact"
                    ) =>
                {
                    crate::sample::fail("JSON 解析需要原语言处理输入类型或精度")
                }
                Expr::Call(..) => crate::sample::fail("当前参数或调用结果超出 AST 支持范围"),
                Expr::Binary(..) => crate::sample::fail("操作数类型或精度需要原语言处理"),
                _ => {}
            }
            return None;
        };
        self.charge(&d)?;
        Some(d)
    }
    fn charge(&mut self, d: &D) -> Option<()> {
        let n = d.json().map_or(0, str::len);
        if n > MAX_BYTES {
            return None;
        }
        self.bytes = self.bytes.checked_sub(n)?;
        Some(())
    }
    fn inner(&mut self, e: &'a Expr, output: bool) -> Option<D> {
        use Expr::*;
        let lang = self.program.lang.as_str();
        match e {
            Fold(d) => Some(d.clone()),
            Field(item, id) => {
                if (*item) != (self.root == "item") {
                    return None;
                }
                self.field(*id)
            }
            Memo(i, body) => {
                if let Some(v) = self.memo.get(*i)?.as_ref() {
                    return Some(v.clone());
                }
                let v = self.eval(body)?;
                self.memo[*i] = Some(v.clone());
                Some(v)
            }
            Literal(s) => Some(D::raw(s)),
            Big(s) => Some(D::Big(s.clone())),
            Var(k) => {
                if let Some((_, v)) = self.vars.iter().rev().find(|(n, _)| *n == k) {
                    return Some(v.clone());
                }
                if k == "undefined" && matches!(lang, "javascript" | "typescript") {
                    return Some(D::Missing);
                }
                let src = self.source?;
                if k == self.root {
                    // A whole-object read could observe pending writes or aliases.
                    return (!self.program.writes).then(|| D::raw(src));
                }
                match k.as_str() {
                    "index" if self.key.is_none() => Some(D::int(self.index as i64)),
                    "length" if self.key.is_none() => Some(D::int(self.length as i64)),
                    "key" => Some(D::text(self.key?)),
                    _ => None,
                }
            }
            Get(x, key) if self.program.writes && matches!(x.as_ref(),Var(n) if n==self.root) => {
                let key = self.eval(key)?;
                if let Some(id) = self.program.fields.find(&key.property_key(lang)?) {
                    return self.field(id);
                }
                access(&D::raw(self.source?), &key, lang)
            }
            Get(x, key) => {
                let v = self.eval(x)?;
                let k = self.eval(key)?;
                let result = access(&v, &k, lang);
                if result.is_none()
                    && self.guarded
                    && lang != "lua"
                    && exceptions::get(lang, &v, &k)
                {
                    self.thrown = Some("字段或下标访问异常");
                }
                result
            }
            If(cond, a, b) => {
                if ops::truth(lang, &self.eval(cond)?)? {
                    self.eval(a)
                } else {
                    self.eval(b)
                }
            }
            Unary(op, x) => {
                let v = self.eval(x)?;
                match op.as_str() {
                    "@nonnull" if !matches!(v, D::Missing) && v.json() != Some("null") => Some(v),
                    "!" | "not" => Some(D::boolean(!ops::truth(lang, &v)?)),
                    "-" if !matches!(lang, "javascript" | "typescript") => {
                        ops::binary(lang, "-", &D::int(0), &v)
                    }
                    "typeof" => Some(D::text(v.ty()?)),
                    "-" => D::numeric(-v.num()?),
                    "+" => D::numeric(v.num()?),
                    _ => None,
                }
            }
            Binary(op, l, r) => {
                let a = self.eval(l)?;
                match op.as_str() {
                    "and" | "or" | "&&" | "||" if !matches!(lang, "javascript" | "typescript") => {
                        let test = ops::truth(lang, &a)?;
                        let take = test == matches!(op.as_str(), "and" | "&&");
                        let v = if take { self.eval(r)? } else { a };
                        return if lang == "php" {
                            Some(D::boolean(ops::truth(lang, &v)?))
                        } else {
                            Some(v)
                        };
                    }
                    "&&" => return if a.truth()? { self.eval(r) } else { Some(a) },
                    "||" => return if a.truth()? { Some(a) } else { self.eval(r) },
                    "??" => {
                        return if matches!(a, D::Missing) || a.json() == Some("null") {
                            self.eval(r)
                        } else {
                            Some(a)
                        }
                    }
                    _ => {}
                }
                let b = self.eval(r)?;
                if op == "/"
                    && matches!(lang, "python" | "lua" | "php")
                    && !matches!((&a, &b), (D::Decimal(_), _) | (_, D::Decimal(_)))
                    && !matches!(self.program.steps.last(),Some(Statement::Return(x)) if std::ptr::eq(x,e))
                {
                    if self.guarded && lang != "lua" && exceptions::binary(lang, op, &a, &b) {
                        self.thrown = Some("除法运算异常");
                    }
                    // An integral quotient can still be a language float.
                    return None;
                }
                let result = ops::binary(lang, op, &a, &b);
                if result.is_none()
                    && self.guarded
                    && lang != "lua"
                    && exceptions::binary(lang, op, &a, &b)
                {
                    self.thrown = Some("运算类型或数值异常");
                }
                result
            }
            Template(parts) => {
                let mut text = String::new();
                for part in parts {
                    text.push_str(&self.eval(part)?.plain()?);
                    if text.len() > MAX_BYTES {
                        return None;
                    }
                }
                Some(D::text(&text))
            }
            Array(parts) => {
                let mut s = String::from("[");
                for x in parts {
                    let v = self.eval_as(x, output)?;
                    if !v.can_pack(output, lang) {
                        return None;
                    }
                    if s.len() > 1 {
                        s.push(',')
                    }
                    s.push_str(v.json()?);
                    if s.len() > MAX_BYTES {
                        return None;
                    }
                }
                s.push(']');
                Some(D::raw(&s))
            }
            Object(parts) => {
                let mut s = String::from("{");
                let mut keys = std::collections::HashSet::new();
                let mut add = |k: &str, raw: &str| -> Option<()> {
                    if !keys.insert(k.to_string()) || s.len() + raw.len() > MAX_BYTES {
                        return None;
                    }
                    if s.len() > 1 {
                        s.push(',')
                    }
                    write!(s, "{}:{}", serde_json::to_string(k).ok()?, raw).ok()
                };
                for (name, x) in parts {
                    let val = self.eval_as(x, output && name.is_some())?;
                    if !val.can_pack(output, lang) {
                        return None;
                    }
                    if let Some(k) = name {
                        if !matches!(val, D::Missing) {
                            add(k, val.json()?)?
                        }
                    } else {
                        field_edits::fields(val.json()?, |k, _, raw| add(k, raw))?
                    }
                }
                s.push('}');
                Some(D::raw(&s))
            }
            Call(name, receiver, args) => self.invoke(name, receiver.as_deref(), args, output),
            Regex(..) | Lambda(..) => None,
        }
    }
    fn sequence(
        &mut self,
        method: &str,
        v: &D,
        args: &'a [Expr],
        join: Option<&str>,
        prefix: Option<(&str, &'a [Expr])>,
        output: bool,
    ) -> Option<D> {
        let mut entries = array(v.json()?)?;
        let Expr::Lambda(names, body) = args.first()? else {
            return None;
        };
        let lang = self.program.lang.as_str();
        let js = matches!(lang, "javascript" | "typescript");
        let reduce = matches!(method, "reduce" | "reduceRight");
        let backwards = method == "reduceRight";
        let len = entries.len();
        if backwards {
            entries.reverse();
        }
        if names.len() > 2 + reduce as usize || args.len() > 1 + reduce as usize {
            return None;
        }
        let mut it = entries.into_iter().enumerate();
        let mut acc = if reduce {
            if args.len() == 2 {
                self.eval(&args[1])?
            } else {
                D::raw(it.next()?.1.get())
            }
        } else {
            D::Missing
        };
        let mut out = if join.is_some() {
            String::new()
        } else {
            String::from("[")
        };
        let mut intermediate = 2;
        let mut commas = 0;
        let mut kept = 0;
        let mut virtual_bytes = 2;
        let mut virtual_commas = 0;
        for (i, part) in it {
            let mut i = if backwards { len - 1 - i } else { i };
            let mut row = D::raw(part.get());
            if let Some((kind, [Expr::Lambda(params, predicate)])) = prefix {
                let pos = self.vars.len();
                self.vars.push((params.first()?, row.clone()));
                if let Some(index) = params.get(1) {
                    self.vars.push((index, D::int(i as i64)))
                }
                let val = self.eval(predicate);
                self.vars.truncate(pos);
                let val = val?;
                if kind == "filter" {
                    if !val.truth()? {
                        continue;
                    }
                } else {
                    // Match re-reading the intermediate JSON. Do not erase
                    // type or reference identity for non-primitive results.
                    if !matches!(val, D::Raw(_) | D::Int(..)) {
                        return None;
                    }
                    let raw = val.json()?;
                    if raw.starts_with(['[', '{']) {
                        return None;
                    }
                    row = val;
                }
                i = kept;
                let raw = row.json()?;
                virtual_bytes += raw.len() + usize::from(kept != 0);
                virtual_commas +=
                    raw.bytes().filter(|&b| b == b',').count() + usize::from(kept != 0);
                if virtual_bytes > MAX_BYTES {
                    return None;
                }
                kept += 1;
            }
            let pos = self.vars.len();
            for (arg, name) in names.iter().enumerate() {
                let v = match arg + usize::from(!reduce) {
                    0 => acc.clone(),
                    1 => row.clone(),
                    _ => D::int(i as i64),
                };
                self.vars.push((name, v))
            }
            let val = self.eval(body);
            self.vars.truncate(pos);
            let val = val?;
            if !js
                && !matches!(method, "map" | "reduce")
                && !matches!(val.json()?, "true" | "false")
            {
                return None;
            }
            if lang == "lua" && reduce && (val.json()?.parse::<i64>().is_err()) {
                return None;
            }
            let item = match method {
                "reduce" | "reduceRight" => {
                    acc = val;
                    continue;
                }
                "map" | "flatMap" => val,
                "findIndex" => {
                    if val.truth()? {
                        return Some(D::int(i as i64));
                    }
                    continue;
                }
                "filter" => {
                    if val.truth()? {
                        row
                    } else {
                        continue;
                    }
                }
                "some" => {
                    if val.truth()? {
                        return Some(D::boolean(true));
                    } else {
                        continue;
                    }
                }
                "every" => {
                    if !val.truth()? {
                        return Some(D::boolean(false));
                    } else {
                        continue;
                    }
                }
                "find" => {
                    if val.truth()? {
                        return Some(row);
                    } else {
                        continue;
                    }
                }
                _ => return None,
            };
            if !item.can_pack(output, lang) {
                return None;
            }
            let raw = item.json()?;
            if let Some(sep) = join {
                // Account for the omitted array as if map had serialized it.
                // Keep the conservative comma limit from array(), including
                // delimiters occurring inside string values.
                intermediate += raw.len() + usize::from(i != 0);
                if intermediate > MAX_BYTES {
                    return None;
                }
                commas += raw.bytes().filter(|&b| b == b',').count() + usize::from(i != 0);
                let delimiter = if i == 0 { "" } else { sep };
                if raw.starts_with(['[', '{']) {
                    return None;
                }
                let text;
                let value;
                let part = match &item {
                    D::Int(..) => raw,
                    _ if raw == "null" => "",
                    _ => {
                        value = D::raw(raw).value()?;
                        text = ir_functions::string(&value)?;
                        &text
                    }
                };
                if out.len() + delimiter.len() + part.len() > MAX_BYTES {
                    return None;
                }
                out.push_str(delimiter);
                out.push_str(part);
                continue;
            }
            let segment = if method == "flatMap" && raw.starts_with('[') {
                let parts = raw[1..raw.len() - 1].trim();
                if parts.is_empty() {
                    continue;
                }
                parts
            } else {
                raw
            };
            if out.len() > 1 {
                out.push(',')
            }
            out.push_str(segment);
            if out.len() > MAX_BYTES {
                return None;
            }
        }
        if prefix.is_some() {
            if virtual_bytes > 2 * MAX_ITEMS && virtual_commas >= MAX_ITEMS {
                return None;
            }
            self.bytes = self.bytes.checked_sub(virtual_bytes)?;
        }
        if join.is_some() {
            if intermediate > 2 * MAX_ITEMS && commas >= MAX_ITEMS {
                return None;
            }
            self.bytes = self.bytes.checked_sub(intermediate)?;
            return Some(D::text(&out));
        }
        match method {
            "some" | "every" => Some(D::boolean(method == "every")),
            "find" if !js && matches!(lang, "ruby" | "php") => Some(D::raw("null")),
            "findIndex" => Some(D::int(-1)),
            "find" | "reduce" | "reduceRight" => Some(acc),
            "map" | "filter" | "flatMap" => {
                out.push(']');
                Some(D::raw(&out))
            }
            _ => None,
        }
    }
    fn invoke(
        &mut self,
        name: &str,
        receiver: Option<&'a Expr>,
        args: &'a [Expr],
        output: bool,
    ) -> Option<D> {
        let lang = self.program.lang.as_str();

        let js = matches!(lang, "javascript" | "typescript");
        if js {
            if let ("@increment", None, [v]) = (name, receiver, args) {
                return D::numeric(self.eval(v)?.num()? + 1.);
            }
            if name == "@for_of" {
                let source = self.eval(receiver?)?;
                return self.sequence("reduce", &source, args, None, None, false);
            }
            if let ("@set_array" | "@set_size", None, [arg]) = (name, receiver, args) {
                if self.program.writes && self.slots.iter().any(|slot| slot.dirty) {
                    return None;
                }
                let v = self.eval(arg)?;
                return arrays::js_unique(name, v.json()?, &mut self.fuel);
            }
            if let ("test", Some(Expr::Regex(p, f)), [x]) = (name, receiver, args) {
                return literal(ir_functions::call(
                    lang,
                    "regex.test",
                    None,
                    &[p.clone().into(), f.clone().into(), self.eval(x)?.value()?],
                )?);
            }
        }
        // Filter/map followed by map or seeded reduce consumes each row
        // once. A catch could observe a change in exception order; disable
        // fusion in handlers and never fuse short-circuit consumers.
        if js && !self.guarded && (name == "map" || name == "reduce" && args.len() == 2) {
            if let Some(Expr::Call(kind, Some(input), head)) = receiver {
                if matches!(kind.as_str(), "filter" | "map")
                    && matches!(head.as_slice(),[Expr::Lambda(names,_)] if names.len()<=2)
                {
                    self.fuel = self.fuel.checked_sub(1)?;
                    let source = self.eval(input)?;
                    return self.sequence(name, &source, args, None, Some((kind, head)), output);
                }
            }
        }
        // map(...).join(literal) can consume primitive results directly. A
        // handler could observe a later callback throwing, so leave guarded
        // calls and dynamic separators in their original evaluation order.
        if js && !self.guarded && name == "join" {
            if let Some(Expr::Call(method, Some(input), params)) = receiver {
                if method == "map" {
                    let sep = match args {
                        [] => Some(",".to_owned()),
                        [Expr::Fold(s)] => s.string(),
                        _ => None,
                    };
                    if let Some(sep) = sep {
                        self.fuel = self.fuel.checked_sub(1)?;
                        let source = self.eval(input)?;
                        let joined =
                            self.sequence(method, &source, params, Some(&sep), None, false)?;
                        if let [arg] = args {
                            self.eval(arg)?;
                        }
                        return Some(joined);
                    }
                }
            }
        }
        let recv = if let Some(r) = receiver {
            let v = self.eval(r);
            if v.is_none()
                && js
                && self.guarded
                && name == "toISOString"
                && args.is_empty()
                && self.thrown.is_none()
            {
                if let Expr::Call(ctor, None, params) = r {
                    if let [arg] = params.as_slice() {
                        if matches!(
                            arg,
                            Expr::Literal(_) | Expr::Field(..) | Expr::Fold(_) | Expr::Var(_)
                        ) && exceptions::invalid_date(lang, ctor, &self.eval(arg)?)
                        {
                            self.thrown = Some("无效日期无法格式化为 ISO 字符串");
                        }
                    }
                }
            }
            Some(v?)
        } else {
            None
        };
        if js {
            if name == "sort" {
                // JS sort mutates its receiver. Only a fresh array or the
                // terminal return can be sorted without visible alias effects.
                let r = receiver?;
                let fresh = matches!(r, Expr::Array(_))
                    || matches!(r,Expr::Call(n,..) if matches!(n.as_str(),"map"|"filter"|"flat"|"flatMap"|"slice"|"concat"|"JSON.parse"|"Object.values"|"Object.keys"|"Object.entries"));
                let terminal = matches!(self.program.steps.last(),Some(Statement::Return(Expr::Call(_,Some(inner),_))) if std::ptr::eq(inner.as_ref(),r));
                if !fresh && !terminal {
                    return None;
                }
                return arrays::js_sort(recv.as_ref()?.json()?, args, &mut self.fuel);
            }
            if let ("replace", Some(r), [Expr::Regex(p, f), x]) = (name, &recv, args) {
                return literal(ir_functions::call(
                    lang,
                    "regex.replace",
                    None,
                    &[
                        p.clone().into(),
                        f.clone().into(),
                        r.value()?,
                        self.eval(x)?.value()?,
                    ],
                )?);
            }
            if matches!(
                name,
                "map"
                    | "filter"
                    | "some"
                    | "every"
                    | "reduce"
                    | "find"
                    | "findIndex"
                    | "flatMap"
                    | "reduceRight"
            ) {
                let v = recv.as_ref()?;
                if self.guarded
                    && (exceptions::call(lang, name, Some(v), &[])
                        || (matches!(name, "reduce" | "reduceRight")
                            && args.len() == 1
                            && v.json().is_some_and(|s| {
                                s.starts_with('[') && s[1..].trim_start().starts_with(']')
                            })))
                {
                    self.thrown = Some("数组方法调用异常");
                    return None;
                }
                return self.sequence(name, v, args, None, None, output);
            }
        }
        // Unlike arbitrary nested division, floor immediately consumes the
        // float and returns a Lua integer. This keeps millisecond timestamps
        // on the fast path without conflating an integral float with an int.
        if let ("lua", "math.floor", None, [Expr::Binary(op, x, y)]) = (lang, name, receiver, args)
        {
            if op == "/" {
                let integer = |v: D| {
                    if let D::Int(i, ..) = v {
                        return Some(i as f64);
                    }
                    let D::Raw(s) = v else { return None };
                    let n = s.parse::<i64>().ok()?;
                    (n.unsigned_abs() <= SAFE as u64).then_some(n as f64)
                };
                let x = integer(self.eval(x)?)?;
                let y = integer(self.eval(y)?)?;
                if y == 0. {
                    return None;
                }
                return Some(D::int((x / y).floor() as i64));
            }
        }
        if !js && recv.is_none() {
            if let Some(method) = name
                .strip_prefix("__ir_")
                .filter(|m| matches!(*m, "reduce" | "map" | "filter" | "find" | "some" | "every"))
            {
                let (seq, params) = args.split_first()?;
                let v = self.eval(seq)?;
                return self.sequence(method, &v, params, None, None, false);
            }
        }
        if lang == "lua" && name == "__guard_parse" {
            if let [Expr::Field(_, id)] = args {
                if self
                    .slots
                    .get(*id)
                    .is_some_and(|s| s.span.is_none() && s.value.is_none())
                {
                    self.thrown = Some("tryParseJson 输入字段不存在");
                    return None;
                }
            }
        }
        let single;
        let values;
        let a: &[D] = match args {
            [] => &[],
            [x] => {
                single = [self.eval(x)?];
                &single
            }
            _ => {
                values = args
                    .iter()
                    .map(|x| self.eval(x))
                    .collect::<Option<Vec<_>>>()?;
                &values
            }
        };
        let parse = matches!(
            (lang, name),
            ("javascript" | "typescript" | "ruby", "JSON.parse")
                | ("python", "json.loads")
                | ("php", "json_decode_exact")
                | (_, "__guard_parse")
        );
        if parse && recv.is_none() {
            if let [v] = a {
                if matches!(v, D::Missing) && js {
                    self.thrown = Some("JSON.parse 输入字段不存在");
                    return None;
                }
                if name == "__guard_parse"
                    && lang == "lua"
                    && !v.json().is_some_and(|text| text.starts_with('"'))
                {
                    self.thrown = Some("tryParseJson 参数不是字符串");
                    return None;
                }
                let raw = v.json()?;
                if raw.starts_with('"') {
                    let kind = if name == "__guard_parse" { 1 } else { 0 };
                    if let Some(hit) = self.cache.get(kind, raw) {
                        return Some(hit);
                    }
                    let Some(decoded) = parse_field::decode(raw, lang)? else {
                        self.invalid_json = true;
                        self.thrown = Some("JSON 解析失败，输入字符串不是有效的 JSON");
                        return None;
                    };
                    if matches!(lang, "python" | "ruby")
                        && name != "__guard_parse"
                        && (decoded.contains('.')
                            || decoded
                                .as_bytes()
                                .windows(2)
                                .any(|w| w[0].is_ascii_digit() && matches!(w[1], b'e' | b'E')))
                    {
                        return None;
                    }
                    let value = D::raw(&decoded);
                    self.cache.put(kind, raw, &value);
                    return Some(value);
                }
                if js {
                    if raw.starts_with('{')
                        || (raw.starts_with('[') && raw[1..].trim_start().starts_with(']'))
                    {
                        self.thrown = Some("JSON 解析失败，对象或空数组转为文本后不是 JSON");
                        return None;
                    }
                    if raw.starts_with('[') {
                        return None;
                    }
                    // parseExact reparses the decimal text, including BigInt/Decimal inputs.
                    return Some(D::raw(raw));
                }
                if matches!(lang, "python" | "ruby")
                    || (lang == "php" && raw.starts_with(['[', '{']))
                {
                    self.thrown = Some("JSON 解析参数不是字符串");
                }
                return None;
            }
        }
        // Only immutable, successful constructors with an exact raw string key.
        // Dates are bound to this program's timezone and decimal inputs retain
        // their original spelling (notably Python's quantum).
        let key = match (name, recv.as_ref(), a) {
            ("dayjs", None, [D::Raw(raw)]) if js => Some((2, raw)),
            ("new Date", None, [D::Raw(raw)]) if js => Some((3, raw)),
            ("Date.parse", None, [D::Raw(raw)]) if js => Some((4, raw)),
            ("decimal" | "Decimal" | "new Decimal", None, [D::Raw(raw)]) if js => Some((5, raw)),
            _ => None,
        }
        .filter(|(_, raw)| raw.starts_with('"'));
        if let Some((kind, input)) = key {
            if let Some(v) = self.cache.get(kind, input) {
                return Some(v);
            }
        }
        let result = self.call_values(name, recv.as_ref(), a);
        if let (Some((kind, input)), Some(value)) = (key, &result) {
            self.cache.put(kind, input, value);
        }
        if result.is_none()
            && self.guarded
            && lang != "lua"
            && exceptions::call(lang, name, recv.as_ref(), a)
        {
            self.thrown = Some("函数参数或接收者类型无效");
        }
        result
    }
    fn call_values(&self, name: &str, receiver: Option<&D>, a: &[D]) -> Option<D> {
        let lang = self.program.lang.as_str();
        let tz = self.program.tz.as_str();
        let js = matches!(lang, "javascript" | "typescript");
        let recv = receiver;
        if js && matches!(name, "flat" | "slice" | "at") {
            if let Some(D::Raw(raw)) = &recv {
                if raw.starts_with('[') {
                    return arrays::js_array(raw, name, a);
                }
            }
        }
        if !js {
            if let Some(v) = arrays::call(lang, name, recv, a) {
                return Some(v);
            }
            if let Some(v) = ops::invoke(lang, name, recv, a) {
                return Some(v);
            }
        }
        if js {
            if matches!(
                (name, &recv),
                ("Decimal.min" | "Decimal.max" | "Decimal.sum", None)
                    | (
                        "eq" | "lt" | "gt" | "lte" | "gte" | "cmp" | "toFixed",
                        Some(D::Decimal(_))
                    )
            ) {
                return ops::invoke(lang, name, recv, a);
            }
            if let Some(D::Date(ms, day)) = &recv {
                if *day && name == "format" {
                    let key = match a {
                        [] => "",
                        [x] => x.json()?,
                        _ => return None,
                    };
                    if let Some(pattern) = self.program.formats.get(key) {
                        return Some(D::text(&pattern.render(*ms, tz)?));
                    }
                }
                return date_method(*ms, *day, tz, name, a);
            }
            if let Some(D::Decimal(n)) = &recv {
                if a.is_empty() {
                    let places = || crate::ir_functions::wide::places(n);
                    match name {
                        "abs" | "absoluteValue" => {
                            return Some(D::Decimal(n.trim_start_matches('-').to_owned()))
                        }
                        "isZero" => return Some(D::boolean(n == "0")),
                        "isInteger" | "isInt" => return Some(D::boolean(places()? <= 0)),
                        "dp" | "decimalPlaces" => return Some(D::int(places()?.max(0) as i64)),
                        _ => {}
                    }
                }
                if let ("toDecimalPlaces" | "toDP", [digits]) = (name, a) {
                    use crate::ir_functions::wide::{rounded, Rounding};
                    let d = digits.json()?.parse::<i32>().ok()?;
                    if !(0..=128).contains(&d) {
                        return None;
                    }
                    let text = rounded(n, d, Rounding::Fixed)?;
                    return ir_functions::decimal_str(lang, "from", &text, None).map(D::Decimal);
                }
                if name == "toString" && a.is_empty() {
                    return Some(D::text(n));
                }
                if let [rhs] = a {
                    let method = match name {
                        "add" | "plus" => "plus",
                        "minus" | "sub" => "minus",
                        "times" | "mul" => "times",
                        "div" | "dividedBy" => "div",
                        _ => return None,
                    };
                    return ir_functions::decimal_str(lang, method, n, Some(&rhs.plain()?))
                        .map(D::Decimal);
                }
                return None;
            }
            if recv.is_none() {
                match (name, a) {
                    ("dayjs" | "dayjs.unix" | "Date.parse" | "new Date", [v]) => {
                        let day = name.starts_with("dayjs");
                        let ms = if name == "dayjs.unix" {
                            dates::time_clip(v.num()? * 1000.)?
                        } else if let Some(s) = v.string() {
                            dates::parse(&s, tz, day)?
                        } else if name != "Date.parse" {
                            dates::time_clip(v.num()?)?
                        } else {
                            return None;
                        };
                        return Some(if name == "Date.parse" {
                            D::int(ms)
                        } else {
                            D::Date(ms, day)
                        });
                    }
                    ("new Decimal" | "Decimal" | "decimal", [x]) => {
                        return ir_functions::decimal_str(lang, "from", &x.plain()?, None)
                            .map(D::Decimal);
                    }
                    ("Decimal.isDecimal", [D::Decimal(_)]) => return Some(D::boolean(true)),
                    ("BigInt", [x]) => {
                        let text = x.plain()?;
                        let text = text.trim_matches(|c: char| {
                            c == '\u{feff}' || c.is_whitespace() && c != '\u{85}'
                        });
                        let value = match x.json()? {
                            "true" => 1,
                            "false" => 0,
                            _ if text.is_empty() => 0,
                            _ if matches!(
                                text.as_bytes(),
                                [b'0', b'x' | b'X' | b'b' | b'B' | b'o' | b'O', ..]
                            ) =>
                            {
                                let base = match text.as_bytes()[1] {
                                    b'b' | b'B' => 2,
                                    b'o' | b'O' => 8,
                                    _ => 16,
                                };
                                if text[2..].starts_with(['+', '-']) {
                                    return None;
                                }
                                i128::from_str_radix(&text[2..], base).ok()?
                            }
                            _ => text.parse::<i128>().ok()?,
                        };
                        return Some(D::Big(value.to_string()));
                    }
                    ("Array.isArray", [v]) => return Some(D::boolean(v.json()?.starts_with('['))),
                    ("JSON.stringify", [v]) => return encode(v, lang, 0),
                    ("JSON.stringify", [v, null, n]) if null.json() == Some("null") => {
                        return encode(v, lang, n.json()?.parse::<usize>().ok()?.min(10))
                    }
                    ("Object.keys" | "Object.values" | "Object.entries", [v]) => {
                        return entries(v, name)
                    }
                    _ => {}
                }
            }
        }
        if recv.is_none()
            && matches!(
                (lang, name),
                ("python", "json.dumps")
                    | ("php", "json_encode_exact")
                    | ("ruby", "JSON.generate")
                    | ("lua", "stringifyJson")
            )
            && a.len() == 1
        {
            return encode(&a[0], lang, 0);
        }
        let r = if let Some(x) = recv {
            Some(x.value()?)
        } else {
            None
        };
        let args = a.iter().map(D::value).collect::<Option<Vec<_>>>()?;
        literal(ir_functions::call(lang, name, r.as_ref(), &args)?)
    }
}
fn encode(v: &D, lang: &str, indent: usize) -> Option<D> {
    let mut buf = vec![];
    serialize::encode(v.json()?, lang, false, indent, &mut buf)?.then_some(())?;
    Some(D::raw(std::str::from_utf8(&buf).ok()?))
}
fn entries(v: &D, name: &str) -> Option<D> {
    let mut s = String::from("[");
    let mut add = |k: &str, value: &str| -> Option<()> {
        if s.len() > 1 {
            s.push(',')
        }
        match name {
            "Object.keys" => s.push_str(k),
            "Object.values" => s.push_str(value),
            _ => write!(s, "[{k},{value}]").ok()?,
        }
        (s.len() <= MAX_BYTES).then_some(())
    };
    let raw = v.json()?;
    if raw.starts_with('[') {
        for (i, x) in array(raw)?.iter().enumerate() {
            add(&format!("\"{i}\""), x.get())?
        }
    } else {
        field_edits::fields(raw, |key, k, val| {
            if key.parse::<u32>().is_ok() {
                None
            } else {
                add(k, val)
            }
        })?;
    }
    s.push(']');
    Some(D::raw(&s))
}
fn date_method(ms: i64, day: bool, tz: &str, name: &str, a: &[D]) -> Option<D> {
    match (name, a) {
        ("toISOString" | "toJSON", []) => Some(D::text(&dates::iso(ms)?)),
        ("format", []) if day => Some(D::text(&dates::format(ms, tz, None)?)),
        ("format", [p]) if day => Some(D::text(&dates::format(ms, tz, Some(&p.string()?))?)),
        ("add" | "subtract", [n, u]) if day => {
            let n = n.json()?.parse::<i64>().ok()?;
            Some(D::Date(
                dates::shift(
                    ms,
                    tz,
                    if name == "add" { n } else { n.checked_neg()? },
                    &u.string()?,
                )?,
                true,
            ))
        }
        ("startOf" | "endOf", [unit]) if day => Some(D::Date(
            dates::boundary(ms, tz, &unit.string()?, name == "endOf")?,
            true,
        )),
        ("diff" | "isBefore" | "isAfter" | "isSame", [v, rest @ ..]) if day => {
            let other = match v {
                D::Date(ms, _) => *ms,
                _ => {
                    if let Some(text) = v.string() {
                        dates::parse(&text, tz, true)?
                    } else {
                        dates::time_clip(v.num()?)?
                    }
                }
            };
            let unit = match rest.first() {
                None => "ms".to_owned(),
                Some(u) => u.string()?,
            };
            match (name, rest) {
                ("diff", [] | [_] | [_, _]) => {
                    let result = dates::diff(ms, other, tz, &unit)?;
                    let value = match rest.get(1).map(D::json) {
                        None | Some(Some("false")) => result.trunc(),
                        Some(Some("true")) => result,
                        _ => return None,
                    };
                    D::numeric(if value == 0. { 0. } else { value })
                }
                ("isBefore", [] | [_]) => {
                    Some(D::boolean(dates::boundary(ms, tz, &unit, true)? < other))
                }
                ("isAfter", [] | [_]) => {
                    Some(D::boolean(dates::boundary(ms, tz, &unit, false)? > other))
                }
                ("isSame", [] | [_]) => Some(D::boolean(
                    dates::boundary(ms, tz, &unit, false)? <= other
                        && dates::boundary(ms, tz, &unit, true)? >= other,
                )),
                _ => None,
            }
        }
        ("clone", []) if day => Some(D::Date(ms, true)),
        ("toDate", []) if day => Some(D::Date(ms, false)),
        ("get", [unit]) if day => {
            let part = match unit.string()?.as_str() {
                "year" | "years" | "y" => "year",
                "month" | "months" | "M" => "month",
                "date" | "dates" | "D" => "date",
                "day" | "days" | "d" => "day",
                "hour" | "hours" | "h" => "hour",
                "minute" | "minutes" | "m" => "minute",
                "second" | "seconds" | "s" => "second",
                "millisecond" | "milliseconds" | "ms" => "millisecond",
                _ => return None,
            };
            Some(D::int(dates::number(ms, tz, part)?))
        }
        ("isValid", []) if day => Some(D::boolean(true)),
        (_, []) if name == "valueOf" || day != name.starts_with("get") => {
            Some(D::int(dates::number(ms, tz, name)?))
        }
        _ => None,
    }
}
fn binary(op: &str, a: &D, b: &D) -> Option<D> {
    if matches!(op, "===" | "!==") {
        let same = if a.ty()? != b.ty()? {
            false
        } else {
            match a.ty()? {
                "string" => a.string()? == b.string()?,
                "number" => a.num()? == b.num()?,
                "bigint" | "boolean" | "undefined" => a.json() == b.json(),
                "object" if a.json() == Some("null") || b.json() == Some("null") => {
                    a.json() == b.json()
                }
                _ => return None,
            }
        };
        return Some(D::boolean(same == (op == "===")));
    }
    if op == "+" && (a.ty()? == "string" || b.ty()? == "string") {
        return Some(D::text(&(a.plain()? + &b.plain()?)));
    }
    if matches!(op, "<" | ">" | "<=" | ">=") {
        let ord = if a.ty()? == "string" && b.ty()? == "string" {
            a.string()?.encode_utf16().cmp(b.string()?.encode_utf16())
        } else {
            a.num()?.partial_cmp(&b.num()?)?
        };
        return Some(D::boolean(match op {
            "<" => ord.is_lt(),
            ">" => ord.is_gt(),
            "<=" => ord.is_le(),
            _ => ord.is_ge(),
        }));
    }
    if a.ty()? == "bigint" && b.ty()? == "bigint" {
        let x = a.json()?.parse::<i128>().ok()?;
        let y = b.json()?.parse::<i128>().ok()?;
        return Some(D::Big(
            match op {
                "+" => x.checked_add(y)?,
                "-" => x.checked_sub(y)?,
                "*" => x.checked_mul(y)?,
                "/" => x.checked_div(y)?,
                "%" => x.checked_rem(y)?,
                _ => return None,
            }
            .to_string(),
        ));
    }
    let operand = |v: &D| {
        if matches!(op, "/" | "*" | "-" | "%")
            && matches!(v,D::Raw(s) if s.starts_with(['"', 't', 'f', 'n']))
        {
            return ir_functions::call("javascript", "Number", None, &[v.value()?])?.as_f64();
        }
        v.num()
    };
    let x = operand(a)?;
    let y = operand(b)?;
    D::numeric(match op {
        "+" => x + y,
        "-" => x - y,
        "*" => x * y,
        "/" => x / y,
        "%" => x % y,
        // powi can round differently from QuickJS (e.g. 0.3 ** 3). Only
        // accelerate integral powers whose result passes D::numeric's safe
        // integer bound. Other rows must replay before any comparison.
        "**" if x.fract() == 0. && y.fract() == 0. && (0.0..=16.0).contains(&y) => x.powi(y as i32),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn js_replays_powers_that_require_rounding() {
        for lang in ["javascript", "typescript"] {
            let cube = compile(lang, "return item ** 3 < 0.027", "UTC", false).unwrap();
            assert_eq!(cube.result("0.3", None, 0, 1), None);
            assert_eq!(cube.result("-2", None, 0, 1).as_deref(), Some("true"));
            assert_eq!(cube.result("1000000", None, 0, 1), None);
            assert!(binary("**", &D::int(3), &D::int(-2)).is_none());
        }
    }
    #[test]
    fn js_containers_and_optional_access_replay_only_unsafe_rows() {
        for lang in ["javascript", "typescript"] {
            let run = |code, row| {
                compile(lang, code, "UTC", false)
                    .unwrap()
                    .result(row, None, 0, 1)
            };
            let chain = "try {return item.x?.a ?? 2} catch(e){return 3}";
            assert_eq!(run(chain, r#"{"x":null}"#), None);
            assert_eq!(run(chain, r#"{"x":{"a":1}}"#).as_deref(), Some("1"));
            let ids = r#"{"ids":["1","2"]}"#;
            assert_eq!(
                run(
                    "return item.ids.map(x=>BigInt(x)).filter(x=>x===1n).length",
                    ids
                ),
                None
            );
            assert_eq!(
                run("return item.ids.map(x=>BigInt(x))", ids).as_deref(),
                Some("[1,2]")
            );
            assert_eq!(run("return Object.keys({a:item.a}).length", "{}"), None);
            assert_eq!(run("return {a:item.a}", "{}").as_deref(), Some("{}"));
            assert_eq!(run("return typeof [1n][0]", "{}"), None);
        }
    }
    #[test]
    fn uncertain_scope_or_intermediate_representation_delegates() {
        for code in [
            "return item.rows.map(x=>{price:x.price})",
            "try{const x=item.x}catch(_){} return x",
            "const a=item; item.x=1; return a.x",
            "return [undefined][0]===null",
            "return item.rows.map(decimal=>decimal(1))",
            "return 9999999999999999999.1",
            "return item.x ?? true || false",
        ] {
            assert!(
                compile("javascript", code, "UTC", false)
                    .and_then(|p| p.result(r#"{"rows":[{"price":1}],"x":2}"#, None, 0, 1))
                    .is_none(),
                "{code}"
            );
        }
    }
}

#[cfg(test)]
mod dialect_tests {
    use super::*;
    #[test]
    fn combined_order_edits() {
        let script = r#"try {
          item.create_time=dayjs(item.create_time).format("YYYY-MM-DD HH:mm:ss")
        }catch(_){}
        const d_100=decimal(100);
        item.price=decimal(item.price).div(d_100)
        item.amount=decimal(item.amount).div(d_100)
        item.copy=item.price.plus(1)
        return item"#;
        let plan = compile("javascript", script, "Asia/Shanghai", false).unwrap();
        assert_eq!(plan.result(r#"{"amount":0,"id":33333333333333333333,"price":1550,"create_time":"2026-12-01T00:00:00Z"}"#,None,0,1).as_deref(),
            Some(r#"{"amount":0,"id":33333333333333333333,"price":15.5,"create_time":"2026-12-01 08:00:00","copy":16.5}"#));
        assert!(plan
            .result(
                r#"{"amount":null,"price":1550,"create_time":"2026-12-01T00:00:00Z"}"#,
                None,
                0,
                1
            )
            .is_none());
        assert!(compile("javascript", script, "UTC", true).is_none());
    }

    #[test]
    fn lua_conditional() {
        let code = "local qty = item.qty\nreturn qty > 0 and qty * 2 or index";
        let plan = compile("lua", code, "", false).expect("IR");
        for (i, n) in [3, 0, -1, 7].iter().enumerate() {
            let raw = format!("{{\"qty\":{n}}}");
            let expected = [6, 1, 2, 14][i].to_string();
            assert_eq!(plan.result(&raw, None, i, 4), Some(expected.clone()));
            let mut bytes = vec![];
            assert!(
                super::super::TransformPlan::compile("lua", code, false)
                    .unwrap()
                    .apply(raw.as_bytes(), i, 4, &mut bytes),
                "row {i}"
            );
            assert_eq!(bytes, expected.as_bytes());
        }
    }
}

#[cfg(test)]
mod pipeline_tests {
    use super::*;
    #[test]
    fn field_lengths_and_captured_length_are_distinct() {
        for (code, expected) in [
            ("return item.rows.length", false),
            ("return index >= length - 10", true),
            ("return item.rows.map(x=>x.id+length)", true),
            ("return item.rows.findIndex(x=>x.id===1)", false),
        ] {
            let p = compile("javascript", code, "UTC", false).expect(code);
            assert_eq!(p.needs_length(), expected, "{code}");
        }
    }
    #[test]
    fn stable_array_order_and_chained_operations() {
        let src = r#"{"rows":[{"id":"a","n":1},{"id":"b","n":2},{"id":"c","n":2}]}"#;
        for (code, want) in [
            (
                "return item.rows.filter(x=>x.n>0).sort((a,b)=>b.n-a.n).map(x=>x.id).join(',')",
                r#""b,c,a""#,
            ),
            (
                "return item.rows.slice(0).sort((a,b)=>a.n-b.n).at(-1).id",
                r#""c""#,
            ),
            ("return item.rows.map(x=>x.n).sort((a,b)=>b-a)", "[2,2,1]"),
            (
                "return item.rows.flatMap(x=>[x.id,x.n])",
                r#"["a",1,"b",2,"c",2]"#,
            ),
            ("return item.rows.map(x=>[x.id]).flat()", r#"["a","b","c"]"#),
            ("return item.rows.findIndex(x=>x.n===2)", "1"),
            ("return item.rows.findIndex(x=>x.n===0)", "-1"),
            ("return item.rows.reduceRight((s,x)=>s+x.id,'')", r#""cba""#),
        ] {
            for lang in ["javascript", "typescript"] {
                let p = compile(lang, code, "UTC", false).expect(code);
                assert_eq!(p.result(src, None, 0, 1).as_deref(), Some(want), "{code}");
            }
        }
        for code in [
            "const sorted=item.rows.sort((a,b)=>b.n-a.n);return item.rows[0].id",
            "return item.rows.sort((a,b)=>a.n-b.id)",
            "return item.rows.sort((a,b)=>a.id-b.id)",
        ] {
            assert!(
                compile("javascript", code, "UTC", false)
                    .and_then(|p| p.result(src, None, 0, 1))
                    .is_none(),
                "{code}"
            );
        }
    }
    #[test]
    fn dayjs_calendar_boundaries_and_comparisons() {
        let src = r#"{"date":"2024-02-29 13:20:05"}"#;
        for (expr, want) in [
            ("startOf('week').format('YYYY-MM-DD')", r#""2024-02-25""#),
            (
                "endOf('month').toISOString()",
                r#""2024-02-29T15:59:59.999Z""#,
            ),
            ("add(1,'year').format('YYYY-MM-DD')", r#""2025-02-28""#),
            ("diff('2024-02-27','hour',true)", "61.334722222222226"),
            (
                "diff(dayjs('2024-01-31'),'month',true)",
                "1.017923013739546",
            ),
            ("diff('2024-03-31','month')", "0"),
            ("isAfter('2024-02-29','day')", "false"),
            ("isSame('2024-02-29','day')", "true"),
            ("isBefore('2024-03-01','day')", "true"),
        ] {
            let code = format!("return dayjs(item.date).{expr}");
            let p = compile("javascript", &code, "Asia/Shanghai", false).expect(expr);
            assert_eq!(p.result(src, None, 0, 1).as_deref(), Some(want), "{expr}");
            let dst = compile("javascript", &code, "America/Los_Angeles", false).expect(expr);
            assert!(dst.result(src, None, 0, 1).is_none(), "{expr}");
        }
    }
}

#[cfg(test)]
#[test]
#[ignore = "manual single-thread IR microbenchmark"]
fn single_thread_ir() {
    let src = r#"{"quantity":1,"price":125,"amount":46,"id":"9007199254740993","p":"[1,2,3]","d":"2025-12-25"}"#;
    for code in [
        "item.quantity += index; item.amount=item.quantity+2; return [item.id,index,item.quantity,item.amount]",
        "return decimal(item.price).times(2).div(100).toString()",
        "return JSON.parse(item.p).map(x=>x+1).join(',')",
        "return dayjs(item.d).format('YYYY-MM-DD HH:mm:ss')",
    ] {
        let p=compile("javascript",code,"UTC",false).unwrap();
        let now=std::time::Instant::now();
        let mut out=Vec::new();
        let mut len=0;
        for i in 0..100_000 {
            out.clear();
            p.append(std::hint::black_box(src),None,i,100_000,&mut out).unwrap();
            len+=out.len();
        }
        println!("{code}: {len} bytes {:?}",now.elapsed());
    }
}
