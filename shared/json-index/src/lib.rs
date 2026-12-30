//! Streaming filter and stable sort shared by the service and Web Worker.
mod aliases;
mod transform;
pub use transform::TransformPlan;
mod expr;
mod projection;
#[cfg(not(feature = "precise-serde"))]
mod row;
#[cfg(feature = "precise-serde")]
mod row {
    pub use serde_json::{from_str as parse, Number, Value as Json};
}
mod number;
mod stream;
use expr::{Expr, Row, Value};
use number::Decimal;
use serde_json::Value as Json;
use std::cmp::Ordering;
use stream::Stream;

#[derive(Eq, PartialEq, Ord, PartialOrd)]
enum Key {
    Number(Decimal),
    Text(Box<str>),
    Last,
}

fn key(value: Value, budget: &mut usize) -> Result<Key, String> {
    let owned;
    let (text, number) = match value {
        Value::Exact(s) => (s, true),
        Value::Num(n) if n.is_finite() => {
            owned = n.to_string();
            (owned.as_str(), true)
        }
        Value::Str(s) => (s, false),
        _ => return Ok(Key::Last),
    };
    if text.len() > 4096 {
        return Err("sort key exceeds 4096 bytes".into());
    }
    *budget = budget
        .checked_sub(text.len())
        .ok_or("sort key budget exceeded")?;
    Ok(if number {
        Key::Number(Decimal::parse(text)?)
    } else {
        Key::Text(text.into())
    })
}

enum Plan {
    Skip,
    Ast(Expr),
    Original,
}
impl Plan {
    pub fn new(lang: &str, src: &str) -> Self {
        if src.is_empty() {
            return Self::Skip;
        }
        match aliases::expand(lang, src).and_then(|s| expr::parse(lang, &s)) {
            Ok(e) => Self::Ast(e),
            Err(_) => Self::Original,
        }
    }
    fn can_fuse(&self) -> bool {
        match self {
            Self::Skip => true,
            Self::Ast(e) => !e.needs_length(),
            Self::Original => false,
        }
    }
    fn eval<'a>(&'a self, row: &Row<'a>) -> Value<'a> {
        match self {
            Self::Skip => Value::Bool(true),
            Self::Original => Value::Invalid,
            Self::Ast(e) => e.eval(row),
        }
    }
}

pub struct Engine {
    pub spans: Vec<[u32; 3]>,
    stream: Stream,
    pub object: bool,
    length: usize,
    processed: usize,
    indexed: bool,
    fused: bool,
    filter: Plan,
    sort: Plan,
    sort_src: String,
    lang: String,
    desc: bool,
    remaining: usize,
    entries: Vec<(u32, Key)>,
    pending: Vec<u32>,
    request: String,
    pub fallbacks: usize,
}
impl Engine {
    pub fn new(spec: &str) -> Result<Self, String> {
        let j: Json = serde_json::from_str(spec).map_err(|e| e.to_string())?;
        let lang = j["lang"].as_str().ok_or("language required")?;
        if !matches!(
            lang,
            "javascript" | "typescript" | "lua" | "ruby" | "python" | "php"
        ) {
            return Err("unsupported language".into());
        }
        let source = |name: &str| match j.get(name) {
            None => Ok(""),
            Some(v) => v.as_str().ok_or("invalid script"),
        };
        let filter = source("filter")?;
        let sort = source("sort")?;
        Ok(Self {
            lang: lang.into(),
            stream: Stream::scan(),
            spans: vec![],
            length: 0,
            object: false,
            indexed: false,
            fused: false,
            processed: 0,
            filter: Plan::new(lang, filter),
            sort: Plan::new(lang, sort),
            sort_src: sort.to_owned(),
            desc: j["desc"] == true,
            remaining: 64 << 20,
            entries: Vec::new(),
            pending: vec![],
            request: String::new(),
            fallbacks: 0,
        })
    }
    /// Opt in before feeding the first bytes. The caller may skip pass two
    /// only when fused() returns true after prepare().
    pub fn enable_fused(&mut self) {
        if self.filter.can_fuse() && self.sort.can_fuse() {
            self.fused = true;
            self.stream = Stream::fused(&self.filter, &self.sort);
        }
    }
    pub fn fused(&self) -> bool {
        self.indexed && self.fused
    }
    pub fn first(&mut self, buf: &[u8]) -> Result<(), String> {
        let mut stream = std::mem::take(&mut self.stream);
        let result = stream.feed(buf, |k, span, raw, projection| {
            if self.spans.len() >= 2_000_000 {
                return Err("成员索引超过 200 万条".into());
            }
            self.spans.push(span);
            if self.fused {
                // Neither expression uses the final length. Use the current
                // validated prefix for bounds checks until the root closes.
                self.length = self.spans.len();
                self.object = k.is_some();
                if self.item(k, raw, projection).is_err() {
                    // A missing path or unsupported coercion may still be valid
                    // in the original language. Discard speculative results.
                    self.fused = false;
                    self.entries.clear();
                    self.processed = 0;
                    self.remaining = 64 << 20;
                }
            }
            Ok(())
        });
        self.stream = stream;
        result
    }
    pub fn prepare(&mut self) -> Result<(), String> {
        self.validate_root()?;
        if !self.fused {
            self.stream = Stream::project(&self.filter, &self.sort);
        }
        Ok(())
    }
    fn validate_root(&mut self) -> Result<(), String> {
        self.stream.finish()?;
        self.length = self.stream.count();
        self.object = self.stream.is_object();
        if self.object && !self.sort_src.is_empty() {
            let src = self.sort_src.trim().trim_end_matches(';').trim_end();
            if src
                != if self.lang == "php" {
                    "return $key"
                } else {
                    "return key"
                }
            {
                return Err("object roots support key sorting only".into());
            }
        }
        if self.length > u32::MAX as usize {
            return Err("too many members".into());
        }
        self.indexed = true;
        Ok(())
    }
    // A small document fits in a single input block. Reuse its original
    // bytes after framing rather than projecting or streaming a second time.
    #[cfg(any(test, target_arch = "wasm32"))]
    fn inline(&mut self, text: &str) -> Result<(), String> {
        if text.len() > 128 * 1024 || self.indexed {
            return Err("invalid inline input".into());
        }
        self.first(text.as_bytes())?;
        self.validate_root()?;
        self.request.push('[');
        for i in 0..self.length {
            let [start, value, end] = self.spans[i].map(|n| n as usize);
            let key = if self.object {
                let prefix = text[start..value]
                    .trim_end()
                    .strip_suffix(':')
                    .ok_or("missing colon")?;
                Some(serde_json::from_str::<String>(prefix).map_err(|e| e.to_string())?)
            } else {
                None
            };
            self.item(key.as_deref(), &text[value..end], None)?;
        }
        self.request.push(']');
        Ok(())
    }
    fn queue(&mut self, i: u32, k: Option<&str>, raw: &str) -> Result<(), String> {
        use std::fmt::Write;
        if !self.pending.is_empty() {
            self.request.push(',')
        }
        let encoded = serde_json::to_string(&k).unwrap();
        write!(&mut self.request, "[{}, {}, {}]", i, encoded, raw).unwrap();
        if self.request.len() > 12 << 20 {
            return Err("script batch exceeds budget".into());
        }
        self.pending.push(i);
        self.fallbacks += 1;
        Ok(())
    }
    fn add(&mut self, i: u32, k: Key) -> Result<(), String> {
        self.remaining = self
            .remaining
            .checked_sub(std::mem::size_of::<(u32, Key)>())
            .ok_or("result index budget exceeded")?;
        self.entries.push((i, k));
        Ok(())
    }
    fn item(
        &mut self,
        k: Option<&str>,
        raw: &str,
        projection: Option<&projection::Projection>,
    ) -> Result<(), String> {
        if self.object != k.is_some() || self.processed >= self.length {
            return Err("source changed".into());
        }
        let i = self.processed as u32;
        self.processed += 1;
        if matches!(self.filter, Plan::Skip) && matches!(self.sort, Plan::Skip) {
            return self.add(i, Key::Last);
        }
        let projected = projection.is_some();
        let item: row::Json = match projection {
            Some(fields) => fields.row()?,
            None => row::parse(raw).map_err(|e| e.to_string())?,
        };
        let row = Row {
            item: &item,
            projected,
            key: k,
            index: i as usize,
            length: self.length,
        };
        match self.filter.eval(&row) {
            Value::Bool(false) => return Ok(()),
            Value::Bool(true) => {}
            Value::Invalid => {
                return if raw.is_empty() {
                    Err("超大成员不支持动态脚本，请使用静态字段路径".into())
                } else {
                    self.queue(i, k, raw)
                }
            }
            _ => return Err(format!("filter returned non-boolean at {i}")),
        }
        let value = self.sort.eval(&row);
        if value == Value::Invalid {
            return if raw.is_empty() {
                Err("超大成员不支持动态脚本，请使用静态字段路径".into())
            } else {
                self.queue(i, k, raw)
            };
        }
        let sk = key(value, &mut self.remaining)?;
        self.add(i, sk)
    }
    pub fn feed(&mut self, buf: &[u8]) -> Result<(), String> {
        if !self.indexed || !self.pending.is_empty() {
            return Err("invalid feed order".into());
        }
        self.request.clear();
        self.request.push('[');
        let mut scan = std::mem::take(&mut self.stream);
        scan.feed(buf, |k, span, raw, projected| {
            if self.spans.get(self.processed) != Some(&span) {
                return Err("成员位置已变化".into());
            }
            self.item(k, raw, projected)
        })?;
        self.stream = scan;
        self.request.push(']');
        Ok(())
    }
    pub fn reply(&mut self, s: &str) -> Result<(), String> {
        let list = serde_json::from_str::<Vec<(bool, &serde_json::value::RawValue)>>(s)
            .map_err(|e| e.to_string())?;
        if list.len() != self.pending.len() {
            return Err("runtime returned wrong row count".into());
        }
        for (i, (keep, ans)) in std::mem::take(&mut self.pending).into_iter().zip(list) {
            if keep {
                let text: String;
                let val = match ans.get().as_bytes()[0] {
                    b'-' | b'0'..=b'9' => Value::Exact(ans.get()),
                    b'"' => {
                        text = serde_json::from_str(ans.get()).map_err(|e| e.to_string())?;
                        Value::Str(&text)
                    }
                    _ => Value::Other,
                };
                let sk = key(val, &mut self.remaining)?;
                self.add(i, sk)?;
            }
        }
        Ok(())
    }
    pub fn finish(&mut self) -> Result<Vec<u32>, String> {
        self.stream.finish()?;
        if !self.pending.is_empty()
            || self.processed != self.length
            || self.object != self.stream.is_object()
        {
            return Err("incomplete or changed source".into());
        }
        let desc = self.desc;
        self.entries.sort_unstable_by(|(i, a), (j, b)| {
            let c = match (a, b) {
                (Key::Last, Key::Last) => Ordering::Equal,
                (Key::Last, _) => Ordering::Greater,
                (_, Key::Last) => Ordering::Less,
                _ if desc => b.cmp(a),
                _ => a.cmp(b),
            };
            c.then(i.cmp(j))
        });
        Ok(self.entries.iter().map(|e| e.0).collect())
    }
}
#[cfg(target_arch = "wasm32")]
mod web {
    use super::*;
    #[derive(Default)]
    struct Session {
        job: Option<Engine>,
        started: bool,
        input: Vec<u8>,
        error: String,
        ids: Vec<u32>,
        transform: Option<TransformPlan>,
        transformed: Vec<u8>,
        holes: Vec<u32>,
    }
    thread_local! {static S:std::cell::RefCell<Session>=Default::default();}
    #[no_mangle]
    pub extern "C" fn input(n: usize) -> *mut u8 {
        S.with(|s| {
            let mut s = s.borrow_mut();
            s.input.resize(n, 0);
            s.input.as_mut_ptr()
        })
    }
    #[no_mangle]
    pub extern "C" fn transform_compile(object: usize) -> usize {
        S.with(|s| {
            let mut s = s.borrow_mut();
            s.transform = serde_json::from_slice::<Json>(&s.input)
                .ok()
                .and_then(|spec| {
                    TransformPlan::compile(
                        spec["lang"].as_str()?,
                        spec["transform"].as_str()?,
                        object != 0,
                    )
                });
            s.transform.is_some() as usize
        })
    }
    #[no_mangle]
    pub extern "C" fn transform_batch(count: usize, length: usize) -> usize {
        S.with(|s| {
            let Session {
                transform,
                input,
                transformed,
                holes,
                ..
            } = &mut *s.borrow_mut();
            transform
                .as_ref()
                .and_then(|plan| plan.batch(input, count, length, transformed, holes))
                .unwrap_or(0)
        })
    }
    fn step(s: &mut Session, op: i32) -> Result<i32, String> {
        let text = || std::str::from_utf8(&s.input).map_err(|e| e.to_string());
        if op == 0 {
            s.job = Some(Engine::new(text()?)?);
            s.ids.clear();
            s.started = false;
            return Ok(0);
        }
        let e = s.job.as_mut().ok_or("missing job")?;
        match op {
            1 => {
                if !s.started {
                    e.enable_fused();
                    s.started = true;
                }
                e.first(&s.input)?;
            }
            2 => {
                e.prepare()?;
                return Ok(e.fused() as i32);
            }
            3 | 6 => {
                if op == 6 {
                    e.inline(text()?)?;
                } else {
                    e.feed(&s.input)?;
                }
                if !e.pending.is_empty() {
                    return Ok(e.request.len() as i32);
                }
            }
            4 => e.reply(text()?)?,
            5 => s.ids = e.finish()?,
            _ => return Err("invalid step".into()),
        }
        Ok(0)
    }
    #[no_mangle]
    pub extern "C" fn run(op: i32) -> i32 {
        S.with(|s| {
            let mut s = s.borrow_mut();
            match step(&mut s, op) {
                Ok(n) => n,
                Err(msg) => {
                    s.error = msg;
                    -(s.error.len() as i32)
                }
            }
        })
    }
    #[no_mangle]
    pub extern "C" fn output(kind: i32) -> usize {
        S.with(|s| {
            let s = s.borrow();
            match kind {
                0 => s.error.as_ptr() as usize,
                1 => s.ids.as_ptr() as usize,
                2 => s.ids.len(),
                8 => s.transformed.as_ptr() as usize,
                9 => s.holes.len() / 2,
                10 => s.holes.as_ptr() as usize,
                _ => {
                    let e = s.job.as_ref().unwrap();
                    match kind {
                        3 => e.request.as_ptr() as usize,
                        4 => e.length,
                        5 => e.object as usize,
                        7 => e.spans.as_ptr() as usize,
                        _ => e.fallbacks,
                    }
                }
            }
        })
    }
}

#[cfg(test)]
mod integration {
    use super::*;
    use serde_json::json;
    fn job(spec: Json, source: &str) -> Result<Engine, String> {
        let mut e = Engine::new(&spec.to_string())?;
        for c in source.as_bytes().chunks(3) {
            e.first(c)?
        }
        e.prepare()?;
        e.feed(source.as_bytes())?;
        Ok(e)
    }
    #[test]
    fn rejects_ambiguous_data_and_budgets() {
        let j = json!({"lang":"javascript","sort":"return item.x;"});
        for text in [
            r#"[{"a":1,"\u0061":2}]"#,
            r#"[{"$serde_json::private::Number":"42"}]"#,
            r#"{"a":1}"#,
        ] {
            assert!(job(j.clone(), text).is_err())
        }
        assert!(job(j, &format!(r#"[{{"x":"{}"}}]"#, "界".repeat(1366))).is_err());
        assert!(job(
            json!({"lang":"javascript","filter":"return item.x;"}),
            r#"[{"x":1}]"#
        )
        .is_err());
    }
    #[test]
    fn invalid_last_descending_and_stable() {
        let mut j = job(
            json!({"lang":"javascript","desc":true,"sort":"return item;"}),
            r#"[null,9,1,9,true,{},[],1.0]"#,
        )
        .unwrap();
        assert_eq!(j.finish().unwrap(), [1, 3, 2, 7, 0, 4, 5, 6]);
    }
    #[test]
    fn pending_never_commits_early() {
        let spec = json!({"lang":"javascript","filter":"return item.ok;","sort":"return item.id;"});
        let mut j = job(spec, r#"[{"id":0,"ok":true},{"id":0},{"id":0,"ok":true}]"#).unwrap();
        assert_eq!(j.pending, [1]);
        assert!(j.finish().is_err());
        assert!(j.reply("[]").is_err());
        j.reply("[[true,0]]").unwrap();
        assert_eq!(j.finish().unwrap(), [0, 1, 2]);
    }
    #[test]
    fn inline_preserves_escaped_keys_and_offsets() {
        let mut job = Engine::new(r#"{"lang":"javascript","sort":"return key"}"#).unwrap();
        job.inline(r#"{"z:" :  1, "a" : 2}"#).unwrap();
        assert_eq!(job.finish().unwrap(), [1, 0]);
    }
    #[test]
    fn fused_projection_preserves_spans_and_exact_order() {
        let spec = json!({"lang":"javascript","filter":"return item.quantity === 1","sort":"return item.amount","desc":true});
        let input = r#"[{"quantity":1,"amount":9007199254740992,"skip":["中文"]},{"quantity":2},{"qua\u006etity":1,"amount":9007199254740993},{"quantity":1,"amount":9007199254740993}]"#;
        let mut e = Engine::new(&spec.to_string()).unwrap();
        e.enable_fused();
        for c in input.as_bytes().chunks(1) {
            e.first(c).unwrap();
        }
        e.prepare().unwrap();
        assert!(e.fused());
        assert_eq!(e.spans, job(spec, input).unwrap().spans);
        assert_eq!(e.finish().unwrap(), [2, 3, 0]);
    }

    #[test]
    fn fused_fallback_replays_unprojected_member_once() {
        let mut e = Engine::new(r#"{"lang":"javascript","filter":"return item.ok"}"#).unwrap();
        e.enable_fused();
        let input = br#"[{"ok":true},{"extra":"keep me"},{"ok":false}]"#;
        e.first(input).unwrap();
        e.prepare().unwrap();
        assert!(!e.fused());
        e.feed(input).unwrap();
        assert_eq!(e.pending, [1]);
        assert!(e.request.contains("keep me"));
        e.reply("[[true,null]]").unwrap();
        assert_eq!(e.finish().unwrap(), [0, 1]);
    }

    #[test]
    fn fused_protects_length_and_validates_ignored_fields() {
        let mut e =
            Engine::new(r#"{"lang":"javascript","filter":"return index >= length - 1"}"#).unwrap();
        e.enable_fused();
        e.first(b"[0,1,2]").unwrap();
        e.prepare().unwrap();
        assert!(!e.fused());
        e.feed(b"[0,1,2]").unwrap();
        assert_eq!(e.finish().unwrap(), [2]);
        let mut e =
            Engine::new(r#"{"lang":"javascript","filter":"return item.a.length === 1"}"#).unwrap();
        e.enable_fused();
        e.first(br#"[{"a":[1]},{"a":"hi"}]"#).unwrap();
        e.prepare().unwrap();
        assert!(e.fused());
        assert_eq!(e.finish().unwrap(), [0]);
        let mut e = Engine::new(r#"{"lang":"javascript","filter":"return item.ok"}"#).unwrap();
        e.enable_fused();
        assert!(e
            .first(br#"[{"ok":false,"ignore":1,"\u0069gnore":2}]"#)
            .is_err());
    }

    #[test]
    fn empty_containers_are_valid() {
        for s in ["[]", "{}"] {
            let mut j = job(json!({"lang":"lua"}), s).unwrap();
            assert!(j.finish().unwrap().is_empty())
        }
    }
}
