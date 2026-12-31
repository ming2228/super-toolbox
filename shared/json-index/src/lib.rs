//! Streaming filter and stable sort shared by the service and Web Worker.
mod aliases;
mod compact;
mod forward;
mod sort;
mod templates;
pub use compact::{Ids, Spans};
mod transform;
pub use transform::TransformPlan;
mod expr;
mod ir_dates;
mod ir_dialects;
mod ir_functions;
mod ir_lower;
mod ir_time;
mod multiline;
mod projection;
#[cfg(not(feature = "precise-serde"))]
mod row;
#[cfg(any(target_arch = "wasm32", test))]
mod sample;
#[cfg(feature = "precise-serde")]
mod row {
    pub use serde_json::{from_str as parse, Value as Json};
}
mod number;
#[cfg(any(target_arch = "wasm32", test))]
mod page_lines;
mod stream;
use expr::{Expr, Row, Value};
use number::Decimal;
use serde_json::Value as Json;
use std::cmp::Ordering;
use stream::Stream;

#[derive(Eq, PartialEq, Ord, PartialOrd)]
enum Key {
    Small(i64),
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
    if number {
        if let Ok(n) = text.parse::<i64>() {
            return Ok(Key::Small(n));
        }
    }
    Ok(if number {
        *budget = budget
            .checked_sub(text.len())
            .ok_or("sort key budget exceeded")?;
        Key::Number(Decimal::parse(text)?)
    } else {
        Key::Text(text.into())
    })
}

enum Plan {
    Skip,
    Ast(Expr),
    Ir(transform::ir::Program),
    Original,
}
impl Plan {
    pub fn new(lang: &str, src: &str, zone: &str) -> Self {
        if src.is_empty() {
            return Self::Skip;
        }
        let normalized = multiline::normalize(lang, src);
        match aliases::expand(lang, &normalized).and_then(|s| expr::parse(lang, &s)) {
            Ok(e) => Self::Ast(e),
            Err(_) => transform::ir::compile(lang, src, zone, true)
                .map(Self::Ir)
                .unwrap_or(Self::Original),
        }
    }
    fn can_fuse(&self) -> bool {
        match self {
            Self::Skip => true,
            Self::Ast(e) => !e.needs_length(),
            Self::Ir(p) => !p.needs_length(),
            Self::Original => false,
        }
    }
    fn eval<'a>(&'a self, row: &Row<'a>, raw: &str, buffer: &'a mut String) -> Value<'a> {
        match self {
            Self::Skip => Value::Bool(true),
            Self::Original => Value::Invalid,
            Self::Ast(e) => e.eval_buffer(row, buffer),
            Self::Ir(program) => {
                let Some(text) = program.result(raw, row.key, row.index, row.length) else {
                    return Value::Invalid;
                };
                match text.as_str() {
                    "true" => Value::Bool(true),
                    "false" => Value::Bool(false),
                    _ if text.starts_with('"') => {
                        let Ok(decoded) = serde_json::from_str(&text) else {
                            return Value::Invalid;
                        };
                        *buffer = decoded;
                        Value::Str(buffer)
                    }
                    _ if matches!(text.as_bytes().first(), Some(b'-' | b'0'..=b'9')) => {
                        *buffer = text;
                        Value::Exact(buffer)
                    }
                    _ => Value::Other,
                }
            }
        }
    }
}

pub struct Engine {
    forward: Option<forward::Forward>,
    kept: bool,
    omit_spans: bool,
    pub spans: Spans,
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
    integers: Vec<(i32, u32)>,
    dense: Option<sort::Dense>,
    texts: sort::TextBuckets,
    ordered: compact::Selection,
    wide: Vec<(i64, u32)>,
    index_replay: bool,
    selection_failed: bool,
    outstanding: std::collections::VecDeque<u32>,
    released: bool,
    entries: Vec<(u32, Key)>,
    pending: Vec<u32>,
    request: String,
    pub fallbacks: usize,
    pub replay_kept: usize,
    deferred: bool,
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
        let zone = j["timeZone"].as_str().unwrap_or_default();
        Ok(Self {
            forward: None,
            kept: false,
            omit_spans: false,
            lang: lang.into(),
            stream: Stream::scan(),
            spans: Spans::default(),
            length: 0,
            object: false,
            indexed: false,
            fused: false,
            processed: 0,
            filter: Plan::new(lang, filter, zone),
            sort: Plan::new(lang, sort, zone),
            sort_src: sort.to_owned(),
            desc: j["desc"] == true,
            remaining: 64 << 20,
            integers: vec![],
            dense: None,
            texts: Default::default(),
            ordered: Default::default(),
            wide: vec![],
            index_replay: false,
            selection_failed: false,
            outstanding: Default::default(),
            released: false,
            entries: Vec::new(),
            pending: vec![],
            request: String::new(),
            fallbacks: 0,
            replay_kept: 0,
            deferred: false,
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
    /// Record only the offsets of incompatible members. Callers must replay
    /// against this same immutable snapshot after the root has been validated.
    pub fn enable_index_replay(&mut self) {
        self.enable_fused();
        self.index_replay = self.selection_compiled();
    }

    pub fn selection_failed(&self) -> bool {
        self.selection_failed
    }
    pub fn take_pending(&mut self) -> Vec<u32> {
        self.outstanding.extend(&self.pending);
        std::mem::take(&mut self.pending)
    }

    pub fn reply_pending(&mut self, ids: Vec<u32>, answers: &str) -> Result<(), String> {
        if !self.pending.is_empty()
            || ids.len() > self.outstanding.len()
            || !self.outstanding.iter().take(ids.len()).eq(ids.iter())
        {
            return Err("unexpected replay order".into());
        }
        let count = ids.len();
        self.pending = ids;
        self.reply(answers)?;
        self.outstanding.drain(..count);
        Ok(())
    }

    pub fn release_stream(&mut self) -> Result<(), String> {
        self.stream.finish()?;
        if !self.indexed || self.processed != self.length || self.object != self.stream.is_object()
        {
            return Err("incomplete or changed source".into());
        }
        self.stream = Stream::default();
        self.released = true;
        Ok(())
    }

    pub fn fused(&self) -> bool {
        self.indexed && self.fused
    }
    pub fn first(&mut self, buf: &[u8]) -> Result<(), String> {
        self.first_to(buf, |_| false)
    }
    pub fn first_to(
        &mut self,
        buf: &[u8],
        mut write: impl FnMut(&[u8]) -> bool,
    ) -> Result<(), String> {
        let mut stream = std::mem::take(&mut self.stream);
        let result = stream.feed(buf, |k, span, raw, projection| {
            let count = if self.omit_spans {
                self.processed
            } else {
                self.spans.len()
            };
            if count >= 2_000_000 {
                return Err("成员索引超过 200 万条".into());
            }
            if !self.omit_spans {
                self.spans.push(span);
            }
            if self.fused {
                // Neither expression uses the final length. Use the current
                // validated prefix for bounds checks until the root closes.
                self.length = count + 1;
                self.object = k.is_some();
                if self.index_replay {
                    self.kept = false;
                    if let Err(err) = self.item(k, raw, projection) {
                        self.selection_failed = true;
                        return Err(err);
                    }
                    if let Some(output) = self.forward.as_mut() {
                        if k.is_some()
                            || self.fallbacks != 0
                            || (self.kept
                                && !output.write(raw, projection, self.processed - 1, &mut write))
                        {
                            self.forward = None;
                        }
                    }
                } else if self.item(k, raw, projection).is_err() || !self.pending.is_empty() {
                    // A missing path or unsupported coercion may still be valid
                    // in the original language. Discard speculative results.
                    self.fused = false;
                    self.fallbacks = 0;
                    self.pending.clear();
                    self.request.clear();
                    self.entries.clear();
                    self.ordered = Default::default();
                    self.wide = vec![];
                    self.integers = Vec::new();
                    self.dense = None;
                    self.texts = Default::default();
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
        if self.object {
            self.forward = None;
        }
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
            let [start, value, end] = self.spans.get(i).unwrap().map(|n| n as usize);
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
        if self.index_replay {
            self.pending.push(i);
            self.fallbacks += 1;
            return Ok(());
        }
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
        // Reserve the ordinary row cost even in dense mode. This permits
        // lossless promotion if a late outlier or replay changes key type.
        if let Some(dense) = &mut self.dense {
            if let Key::Small(n) = k {
                if dense.try_add(n, i) {
                    self.remaining = self
                        .remaining
                        .checked_sub(8)
                        .ok_or("result index budget exceeded")?;
                    return Ok(());
                }
            }
            self.integers = self.dense.take().unwrap().expand();
        }
        if let Key::Text(text) = &k {
            if self.texts.add(text, i, &mut self.remaining)? {
                return Ok(());
            }
        }
        let charge = match k {
            Key::Small(n) if self.wide.is_empty() && i32::try_from(n).is_ok() => {
                std::mem::size_of::<(i32, u32)>()
            }
            Key::Small(_) => {
                std::mem::size_of::<(i64, u32)>()
                    + self.integers.len()
                        * (std::mem::size_of::<(i64, u32)>() - std::mem::size_of::<(i32, u32)>())
            }
            _ => std::mem::size_of::<(u32, Key)>(),
        };
        self.remaining = self
            .remaining
            .checked_sub(charge)
            .ok_or("result index budget exceeded")?;
        match k {
            Key::Small(n) if self.wide.is_empty() && i32::try_from(n).is_ok() => {
                self.integers.push((n as i32, i));
                if self.integers.len() == sort::SAMPLE && self.entries.is_empty() {
                    self.dense = sort::Dense::probe(&self.integers);
                    if self.dense.is_some() {
                        self.integers = Vec::new();
                    }
                }
            }
            Key::Small(n) => {
                if self.wide.is_empty() {
                    self.wide.reserve(self.integers.len() + 1);
                    self.wide.extend(
                        std::mem::take(&mut self.integers)
                            .into_iter()
                            .map(|(n, i)| (n as i64, i)),
                    );
                }
                self.wide.push((n, i))
            }
            other => self.entries.push((i, other)),
        }
        Ok(())
    }
    fn keep(&mut self, i: u32) -> Result<(), String> {
        if !matches!(self.filter, Plan::Skip) {
            self.ordered.keep(i as usize)
        }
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
            self.kept = true;
            return self.keep(i);
        }
        let projected = projection.is_some();
        let scalar = projection.filter(|fields| fields.scalar_only());
        let item: row::Json = match projection {
            Some(_) if scalar.is_some() => row::Json::Null,
            Some(fields) => fields.row()?,
            // The IR reads the raw member and the sandbox receives it unchanged.
            // Only the legacy AST needs a decoded row for inline evaluation.
            None if !matches!(self.filter, Plan::Ast(_)) && !matches!(self.sort, Plan::Ast(_)) => {
                row::Json::Null
            }
            None => row::parse(raw).map_err(|e| e.to_string())?,
        };
        let row = Row {
            item: &item,
            projected,
            scalar,
            key: k,
            index: i as usize,
            length: self.length,
        };
        match self.filter.eval(&row, raw, &mut String::new()) {
            Value::Bool(false) => return Ok(()),
            Value::Bool(true) => {}
            Value::Invalid => {
                return if raw.is_empty() && !self.index_replay {
                    Err("超大成员不支持动态脚本，请使用静态字段路径".into())
                } else {
                    self.queue(i, k, raw)
                }
            }
            _ => return Err(format!("过滤脚本必须返回布尔值，索引 {i}")),
        }
        if matches!(self.sort, Plan::Skip) {
            self.kept = true;
            return self.keep(i);
        }
        let mut buffer = String::new();
        let value = self.sort.eval(&row, raw, &mut buffer);
        if value == Value::Invalid {
            return if raw.is_empty() && !self.index_replay {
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
            if self.spans.get(self.processed) != Some(span) {
                return Err("成员位置已变化".into());
            }
            self.item(k, raw, projected)
        })?;
        self.stream = scan;
        self.request.push(']');
        Ok(())
    }
    // Used only when collecting a sparse replay request. A deferred
    // selection must never be published as a finished result.
    pub fn defer_pending(&mut self) {
        self.pending.clear();
        self.deferred = true;
    }
    pub fn pending_rows(&self) -> Option<&str> {
        (!self.pending.is_empty()).then_some(self.request.as_str())
    }
    pub fn selection_compiled(&self) -> bool {
        !matches!(self.filter, Plan::Original) && !matches!(self.sort, Plan::Original)
    }
    pub fn reply(&mut self, s: &str) -> Result<(), String> {
        let list = serde_json::from_str::<Vec<(bool, &serde_json::value::RawValue)>>(s)
            .map_err(|e| e.to_string())?;
        if list.len() != self.pending.len() {
            return Err("runtime returned wrong row count".into());
        }
        for (i, (keep, ans)) in std::mem::take(&mut self.pending).into_iter().zip(list) {
            if keep {
                self.replay_kept += 1;
                if matches!(self.sort, Plan::Skip) {
                    self.keep(i)?;
                    continue;
                }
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
    pub fn finish(&mut self) -> Result<Ids, String> {
        if !self.released {
            self.release_stream()?;
        }
        if !self.outstanding.is_empty()
            || self.deferred
            || !self.pending.is_empty()
            || self.processed != self.length
        {
            return Err("incomplete or changed source".into());
        }
        if matches!(self.sort, Plan::Skip) {
            return Ok(std::mem::take(&mut self.ordered)
                .finish(self.length, matches!(self.filter, Plan::Skip)));
        }
        let desc = self.desc;
        if let Some(dense) = self.dense.take() {
            return Ok(dense.finish(self.length, desc));
        }
        let mut small = std::mem::take(&mut self.integers);
        let mut wide = std::mem::take(&mut self.wide);
        sort::integers(&mut small, desc);
        wide.sort_unstable_by_key(|&(n, i)| (if desc { !n } else { n }, i));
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
        // Both runs are sorted with source position as the last tie breaker.
        // Compare a boundary integer exactly, without allocating decimal keys.
        let mut texts = std::mem::take(&mut self.texts);
        let count = small.len() + wide.len() + self.entries.len() + texts.extra;
        let mut ids = Ids::packed(self.length, count);
        let mut ints = small
            .into_iter()
            .map(|(n, i)| (n as i64, i))
            .chain(wide)
            .peekable();
        let entries = std::mem::take(&mut self.entries);
        for (id, key) in &entries {
            while let Some(&(n, i)) = ints.peek() {
                let order = match key {
                    Key::Number(d) => d.cmp_integer(n),
                    Key::Text(_) => Ordering::Greater,
                    Key::Last => {
                        ids.extend(ints.by_ref().map(|e| e.1));
                        break;
                    }
                    Key::Small(_) => unreachable!(),
                };
                let order = if desc { order.reverse() } else { order };
                if order.then(id.cmp(&i)).is_lt() {
                    break;
                }
                ids.push(i);
                ints.next();
            }
            if let Key::Text(text) = key {
                if texts.emit(text, &mut ids) {
                    continue;
                }
            }
            ids.push(*id);
        }
        ids.extend(ints.map(|e| e.1));
        Ok(ids)
    }
}
#[cfg(target_arch = "wasm32")]
mod web {
    use super::*;
    #[derive(Default)]
    struct Session {
        job: Option<Engine>,
        sample: Option<sample::Probe>,
        started: bool,
        emitted: usize,
        uniform: usize,
        line_bytes: Vec<u8>,
        line_pair: u16,
        batch_ids: Vec<u32>,
        batch_spans: Vec<[u32; 3]>,
        input: Vec<u8>,
        error: String,
        ids: Ids,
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
    // Input contains only the current stage's source. No rows, session
    // state or user code are needed to check the actual planner selection.
    #[no_mangle]
    pub extern "C" fn script_status(transform: usize, object: usize) -> usize {
        S.with(|s| {
            let s = s.borrow();
            let Ok(spec) = serde_json::from_slice::<Json>(&s.input) else {
                return 0;
            };
            let (Some(lang), Some(src)) = (spec["lang"].as_str(), spec["code"].as_str()) else {
                return 0;
            };
            transform::ir::LIMIT_HIT.with(|hit| {
                hit.set(0);
                transform::ir::CAUGHT_NAME.with(|name| name.borrow_mut().clear());
                transform::ir::FAILURE_LINE.with(|line| line.set(0));
                let fallback = if transform != 0 {
                    TransformPlan::compile(lang, src, object != 0).is_none()
                } else {
                    matches!(Plan::new(lang, src, ""), Plan::Original)
                };
                if fallback {
                    let line = transform::ir::FAILURE_LINE.with(|line| line.get());
                    (line << 16) | hit.get().max(1)
                } else {
                    0
                }
            })
        })
    }
    #[no_mangle]
    pub extern "C" fn caught_name() -> usize {
        S.with(|s| {
            let mut s = s.borrow_mut();
            transform::ir::CAUGHT_NAME.with(|name| s.input = name.borrow().as_bytes().to_vec());
            s.input.len()
        })
    }
    // The sample protocol uses output(0) for both results and errors.
    fn sample_call(f: impl FnOnce(&mut Session) -> Result<String, String>) -> i32 {
        S.with(|s| {
            let mut s = s.borrow_mut();
            match f(&mut s) {
                Ok(text) => {
                    s.error = text;
                    s.error.len() as i32
                }
                Err(msg) => {
                    s.error = msg;
                    -(s.error.len() as i32)
                }
            }
        })
    }

    #[no_mangle]
    pub extern "C" fn sample_compile(object: usize, length: usize) -> i32 {
        sample_call(|s| {
            s.sample = None;
            s.sample = Some(sample::Probe::new(&s.input, object != 0, length)?);
            Ok(String::new())
        })
    }

    #[no_mangle]
    pub extern "C" fn sample_batch(stage: usize) -> i32 {
        sample_call(|s| {
            s.sample
                .as_ref()
                .ok_or("missing sample")?
                .batch(stage, &s.input)
        })
    }

    #[no_mangle]
    pub extern "C" fn transform_compile(object: usize) -> usize {
        S.with(|s| {
            let mut s = s.borrow_mut();
            s.transform = serde_json::from_slice::<Json>(&s.input)
                .ok()
                .and_then(|spec| {
                    TransformPlan::compile_with_zone(
                        spec["lang"].as_str()?,
                        spec["transform"].as_str()?,
                        object != 0,
                        spec["timeZone"].as_str().unwrap_or_default(),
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
            s.transform = None;
            s.job = Some(Engine::new(text()?)?);
            s.ids = Ids::default();
            s.started = false;
            s.emitted = 0;
            s.uniform = 0;
            s.line_pair = 0;
            s.line_bytes = Vec::new();
            s.batch_ids.clear();
            s.batch_spans.clear();
            return Ok(0);
        }
        let e = s.job.as_mut().ok_or("missing job")?;
        match op {
            8 if !s.started => {
                let spec = serde_json::from_slice::<Json>(&s.input).map_err(|e| e.to_string())?;
                e.enable_index_replay();
                s.started = true;
                let active = e.start_output(
                    spec["transform"].as_str().unwrap_or_default(),
                    spec["timeZone"].as_str().unwrap_or_default(),
                );
                // A transform alone has implicit identity order. If its output
                // fails, restart from the same immutable Blob in indexed mode.
                e.omit_spans = active && matches!(e.filter, Plan::Skip);
                return Ok(active as i32);
            }
            9 => e.forward = None,
            1 => {
                if !s.started {
                    e.enable_index_replay();
                    if !matches!(e.sort, Plan::Skip) {
                        e.stream.line_bytes = Some(Vec::new());
                    }
                    s.started = true;
                }
                if e.forward.is_some() {
                    s.transformed.clear();
                    e.first_to(&s.input, |row| {
                        if s.transformed.len() + row.len() + 1 > 9 << 20 {
                            return false;
                        }
                        s.transformed.push(if s.emitted == 0 { b'[' } else { b',' });
                        s.transformed.extend_from_slice(row);
                        s.emitted += 1;
                        true
                    })?;
                } else {
                    e.first(&s.input)?;
                }
            }
            2 => {
                s.uniform = e.stream.uniform_lines();
                s.line_pair = e.stream.line_pair;
                s.line_bytes = e.stream.line_bytes.take().unwrap_or_default();
                e.prepare()?;
                if e.fused() {
                    e.release_stream()?;
                    e.outstanding = std::mem::take(&mut e.pending).into();
                } else {
                    e.index_replay = false;
                }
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
            7 => {
                let n = u32::from_le_bytes(
                    s.input.get(..4).ok_or("missing count")?.try_into().unwrap(),
                ) as usize;
                if n > e.outstanding.len() {
                    return Err("invalid batch".into());
                }
                let ids = e.outstanding.iter().copied().take(n).collect();
                e.reply_pending(
                    ids,
                    std::str::from_utf8(&s.input[4..]).map_err(|e| e.to_string())?,
                )?;
            }
            5 => s.ids = e.finish()?,
            // The worker has committed to source-order output. Return the
            // permutation and replay allocations before filling the read buffer.
            10 if e.released && e.outstanding.is_empty() => {
                s.ids = Ids::default();
                e.outstanding = Default::default();
                s.line_bytes = Vec::new();
                e.request = String::new();
                s.transformed = Vec::new();
            }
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
    pub extern "C" fn source_window(first: usize) -> usize {
        S.with(|cell| {
            let mut s = cell.borrow_mut();
            let Session {
                job, batch_spans, ..
            } = &mut *s;
            let Some(e) = job else { return 0 };
            page_lines::source_window(&e.spans, first, batch_spans)
        })
    }
    // Reuse the selection window for counts. No view survives another
    // index_window call or a growth of linear memory.
    #[no_mangle]
    pub extern "C" fn line_batch(count: usize) -> usize {
        S.with(|cell| {
            let mut s = cell.borrow_mut();
            let Session {
                input, batch_ids, ..
            } = &mut *s;
            if page_lines::measure(input, count, batch_ids).is_none() {
                return 0;
            }
            batch_ids.as_ptr() as usize
        })
    }
    // Materialize only one gather window in output order. The caller renews
    // views after transform_batch because linear memory can grow.
    #[no_mangle]
    pub extern "C" fn index_window(first: usize, replay: bool) -> usize {
        S.with(|cell| {
            let mut session = cell.borrow_mut();
            let Session {
                job,
                ids,
                batch_ids,
                batch_spans,
                ..
            } = &mut *session;
            let Some(e) = job else { return 0 };
            batch_ids.clear();
            batch_spans.clear();
            let limit = if replay {
                1 << 20
            } else if matches!(e.sort, Plan::Skip) {
                4 << 20
            } else {
                24 << 20
            };
            let cap = if replay { 1024 } else { 65536 };
            let mut bytes = 0;
            let mut selected = ids.iter_from(first);
            for i in first..first.saturating_add(cap) {
                let Some(id) = (if replay {
                    e.outstanding.get(i).copied()
                } else {
                    selected.next()
                }) else {
                    break;
                };
                let Some(span) = e.spans.get(id as usize) else {
                    break;
                };
                let len = span[2] - span[0];
                if i > first && (len > 8 << 20 || (replay && len > limit - bytes)) {
                    break;
                }
                batch_ids.push(id);
                batch_spans.push(span);
                bytes += len;
                if bytes >= limit || len > 8 << 20 {
                    break;
                }
            }
            batch_ids.len()
        })
    }
    #[no_mangle]
    pub extern "C" fn output(kind: i32) -> usize {
        S.with(|s| {
            let s = s.borrow();
            match kind {
                0 => s.error.as_ptr() as usize,
                12 => s.input.as_ptr() as usize,
                15 => s.transform.as_ref().map_or(0, |t| t.execution_stats().0),
                16 => s.transform.as_ref().map_or(0, |t| t.execution_stats().1),
                17 => s.transform.as_ref().is_some_and(|t| t.execution_stats().2) as usize,
                18 => s.job.as_ref().is_some_and(Engine::fused) as usize,

                19 => s.job.as_ref().is_some_and(|e| e.forward.is_some()) as usize,
                20 => s.transformed.len(),
                21 => s.job.as_ref().is_some_and(|e| e.omit_spans) as usize,
                22 => s.emitted,
                26 => s.uniform,
                28 => s.line_pair as usize,
                27 => {
                    if s.line_bytes.is_empty() {
                        0
                    } else {
                        s.line_bytes.as_ptr() as usize
                    }
                }
                23..=25 => {
                    let (h, l, c) = s
                        .job
                        .as_ref()
                        .and_then(Engine::output_stats)
                        .unwrap_or_default();
                    [h, l, c as usize][kind as usize - 23]
                }
                14 => s.job.as_ref().map_or(0, |e| e.outstanding.len()),
                1 => s.batch_ids.as_ptr() as usize,
                7 => s.batch_spans.as_ptr() as usize,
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
                        11 => e.replay_kept,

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
    fn compact_sort_and_decimal_promotion() {
        let spec = json!({"lang":"javascript","desc":true,"sort":"return item;"});
        let mut ints = job(spec.clone(), "[-2147483648,0,2147483647,0]").unwrap();
        assert_eq!(ints.integers.len(), 4);
        assert_eq!(ints.finish().unwrap(), [2, 1, 3, 0]);
        let mut mixed = job(spec, "[0,-1,0.5,1,0.0,1e1,2147483648,null]").unwrap();
        assert_eq!(mixed.finish().unwrap(), [6, 5, 3, 2, 0, 4, 1, 7]);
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
    fn ir_filter_and_projected_sort_preserve_raw_fallbacks() {
        let spec = json!({
            "lang": "javascript",
            "filter": "return item.name.toLowerCase() === 'abc'",
            "sort": "return item.rank"
        });
        let mut e = job(spec, r#"[{"name":"ABC","rank":2},{"name":null,"rank":0},{"name":"abc","rank":1},{"name":"d","rank":3}]"#).unwrap();
        assert!(matches!(e.filter, Plan::Ir(_)));
        assert!(matches!(e.sort, Plan::Ast(_)));
        assert_eq!(e.pending, [1]);
        assert_eq!(e.request, r#"[[1, null, {"name":null,"rank":0}]]"#);
        e.reply("[[false,null]]").unwrap();
        assert_eq!(e.finish().unwrap(), [2, 0]);
    }
    #[test]
    fn ir_sort_uses_script_zone_and_stable_ties() {
        let spec = json!({
            "lang": "typescript",
            "timeZone": "Asia/Shanghai",
            "sort": "return new Date(item.created).getTime()"
        });
        let mut e = job(spec, r#"[{"created":"2026-12-01 08:00:00"},{"created":"2026-12-01T00:00:00Z"},{"created":"2026-12-01 07:00:00"}]"#).unwrap();
        assert!(matches!(e.sort, Plan::Ir(_)));
        assert_eq!(e.fallbacks, 0);
        assert_eq!(e.finish().unwrap(), [2, 0, 1]);
    }
    #[test]
    fn inline_preserves_escaped_keys_and_offsets() {
        let mut job = Engine::new(r#"{"lang":"javascript","sort":"return key"}"#).unwrap();
        job.inline(r#"{"z:" :  1, "a" : 2}"#).unwrap();
        assert_eq!(job.finish().unwrap(), [1, 0]);
    }
    #[test]
    fn fused_ir_and_static_sort_replay_only_on_incompatible_rows() {
        let spec = json!({"lang":"javascript","filter":"return item.name.toLowerCase() === 'abc'","sort":"return item.rank"});
        for name in [r#""ABC""#, "null"] {
            let input = format!(r#"[{{"name":"abc","rank":3}},{{"name":{name},"rank":1}}]"#);
            let mut engine = Engine::new(&spec.to_string()).unwrap();
            engine.enable_fused();
            for part in input.as_bytes().chunks(3) {
                engine.first(part).unwrap();
            }
            engine.prepare().unwrap();
            assert_eq!(engine.fused(), name != "null");
            if !engine.fused() {
                engine.feed(input.as_bytes()).unwrap();
                assert_eq!(engine.pending, [1]);
                assert_eq!(engine.fallbacks, 1);
                engine.reply("[[true,1]]").unwrap();
            }
            assert_eq!(engine.finish().unwrap(), [1, 0]);
        }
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
    fn index_replay_keeps_prefix_and_checks_batches() {
        let mut e = Engine::new(r#"{"lang":"javascript","filter":"return item.ok"}"#).unwrap();
        e.enable_index_replay();
        for part in br#"[{"ok":true},{},{"ok":false},{},{"ok":true}]"#.chunks(3) {
            e.first(part).unwrap();
        }
        e.prepare().unwrap();
        assert!(e.fused());
        assert_eq!(e.take_pending(), [1, 3]);
        assert!(e.finish().is_err());
        assert!(e.reply_pending(vec![3], "[[true,null]]").is_err());
        e.reply_pending(vec![1], "[[true,null]]").unwrap();
        e.reply_pending(vec![3], "[[false,null]]").unwrap();
        assert!(e.entries.is_empty() && e.integers.is_empty());
        assert_eq!(e.finish().unwrap(), [0, 1, 4]);
    }

    #[test]
    fn mixed_keys_merge_exactly_in_both_directions() {
        let input = r#"[1,1.0,-9223372036854775808,1e0,null,"a",0,-0.1,9007199254740993,9007199254740992.999,9223372036854775808]"#;
        for (desc, expected) in [
            (false, [2, 7, 6, 0, 1, 3, 9, 8, 10, 5, 4]),
            (true, [5, 10, 8, 9, 0, 1, 3, 6, 7, 2, 4]),
        ] {
            let mut e = job(
                json!({"lang":"javascript","sort":"return item","desc":desc}),
                input,
            )
            .unwrap();
            assert!(!e.wide.is_empty());
            assert_eq!(e.finish().unwrap(), expected);
        }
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

#[cfg(test)]
mod multiline_integration {
    use super::{Engine, TransformPlan};

    #[test]
    fn native_plans_keep_multiline_selection_and_projection_accelerated() {
        for lang in ["javascript", "typescript", "python", "ruby", "php", "lua"] {
            let field = match lang {
                "ruby" | "python" => "item[\"price\"]",
                "php" => "$item->price",
                _ => "item.price",
            };
            let end = if lang == "php" { ";" } else { "" };
            for sep in [" ", "\n  ", "\r\n  "] {
                let statement =
                    |operation: &str| format!("return ({sep}{field}{operation}{sep}){end}");
                let spec = serde_json::json!({
                    "lang":lang,"filter":statement("> 0"),"sort":statement("+ 1"),"desc":false
                });
                let source = br#"[{"price":5},{"price":0},{"price":2}]"#;
                let mut engine = Engine::new(&spec.to_string()).unwrap();
                assert!(engine.selection_compiled(), "{lang}");
                engine.first(source).unwrap();
                engine.prepare().unwrap();
                engine.feed(source).unwrap();
                assert!(engine.pending_rows().is_none(), "{lang}");
                assert_eq!(engine.finish().unwrap(), [2, 0]);
                let plan = TransformPlan::compile(lang, &statement("* 2"), false).unwrap();
                let mut out = Vec::new();
                assert!(plan.apply(br#"{"price":2}"#, 2, 3, &mut out), "{lang}");
                assert_eq!(out, b"4");
            }
        }
    }
}
