//! Pre-integration harness, shared by native and browser. No document writes.
mod aliases;
mod expr;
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
    fn new(lang: &str, src: &str) -> Self {
        if src.is_empty() {
            return Self::Skip;
        }
        match aliases::expand(lang, src).and_then(|s| expr::parse(lang, &s)) {
            Ok(e) => Self::Ast(e),
            Err(_) => Self::Original,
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

struct Engine {
    stream: Stream,
    object: bool,
    length: usize,
    processed: usize,
    indexed: bool,
    filter: Plan,
    sort: Plan,
    sort_src: String,
    lang: String,
    desc: bool,
    remaining: usize,
    entries: Vec<(u32, Key)>,
    pending: Vec<u32>,
    request: String,
    fallbacks: usize,
}
impl Engine {
    fn new(spec: &str) -> Result<Self, String> {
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
            stream: Stream::default(),
            length: 0,
            object: false,
            indexed: false,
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
    fn first(&mut self, buf: &[u8]) -> Result<(), String> {
        self.stream.feed(buf, |_, _, _| Ok(()))
    }
    fn prepare(&mut self) -> Result<(), String> {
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
        self.stream = Stream::default();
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
    fn item(&mut self, k: Option<&str>, raw: &str) -> Result<(), String> {
        if self.object != k.is_some() || self.processed >= self.length {
            return Err("source changed".into());
        }
        let i = self.processed as u32;
        self.processed += 1;
        if matches!(self.filter, Plan::Skip) && matches!(self.sort, Plan::Skip) {
            return self.add(i, Key::Last);
        }
        let item = serde_json::from_str::<Json>(raw).map_err(|e| e.to_string())?;
        let row = Row {
            item: &item,
            key: k,
            index: i as usize,
            length: self.length,
        };
        match self.filter.eval(&row) {
            Value::Bool(false) => return Ok(()),
            Value::Bool(true) => {}
            Value::Invalid => return self.queue(i, k, raw),
            _ => return Err(format!("filter returned non-boolean at {i}")),
        }
        let value = self.sort.eval(&row);
        if value == Value::Invalid {
            return self.queue(i, k, raw);
        }
        let sk = key(value, &mut self.remaining)?;
        self.add(i, sk)
    }
    fn feed(&mut self, buf: &[u8]) -> Result<(), String> {
        if !self.indexed || !self.pending.is_empty() {
            return Err("invalid feed order".into());
        }
        self.request.clear();
        self.request.push('[');
        let mut scan = std::mem::take(&mut self.stream);
        scan.feed(buf, |k, _, raw| self.item(k, raw))?;
        self.stream = scan;
        self.request.push(']');
        Ok(())
    }
    fn reply(&mut self, s: &str) -> Result<(), String> {
        let list = serde_json::from_str::<Vec<Json>>(s).map_err(|e| e.to_string())?;
        if list.len() != self.pending.len() {
            return Err("runtime returned wrong row count".into());
        }
        for (i, ans) in std::mem::take(&mut self.pending).into_iter().zip(list) {
            if ans[0]
                .as_bool()
                .ok_or_else(|| format!("filter returned non-boolean at {i}"))?
            {
                let val = match &ans[1] {
                    Json::Number(n) => Value::Exact(n.as_str()),
                    Json::String(s) => Value::Str(s),
                    _ => Value::Other,
                };
                let sk = key(val, &mut self.remaining)?;
                self.add(i, sk)?;
            }
        }
        Ok(())
    }
    fn finish(&mut self) -> Result<Vec<u32>, String> {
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
#[cfg(not(target_arch = "wasm32"))]
pub fn native() -> Result<(), String> {
    use std::{
        io::{self, Read, Seek, Write},
        time::Instant,
    };
    let args: Vec<_> = std::env::args().collect();
    let file = std::fs::File::open(&args[1]).map_err(|e| e.to_string())?;
    let mut file = io::BufReader::new(file);
    let stamp = || {
        std::fs::metadata(&args[1])
            .and_then(|m| Ok((m.len(), m.modified()?)))
            .map_err(|e| e.to_string())
    };
    let initial = stamp()?;
    let mut e = Engine::new(&args[2])?;
    let mut buf = vec![0; 131072];
    let mut times = vec![];
    for pass in 0..2 {
        let t = Instant::now();
        file.rewind().map_err(|e| e.to_string())?;
        loop {
            let n = file.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            if pass == 0 {
                e.first(&buf[..n])?;
                continue;
            }
            e.feed(&buf[..n])?;
            if !e.pending.is_empty() {
                println!(
                    "?{} {} {}",
                    e.length,
                    e.object,
                    e.request.replace('\n', " ").replace('\r', " ")
                );
                io::stdout().flush().map_err(|e| e.to_string())?;
                let mut line = String::new();
                use std::io::BufRead;
                io::stdin()
                    .lock()
                    .take(16 * 1024 * 1024 + 1)
                    .read_line(&mut line)
                    .map_err(|e| e.to_string())?;
                if !line.ends_with("\n") {
                    return Err("incomplete or oversized reply".into());
                }
                e.reply(&line)?;
            }
        }
        if pass == 0 {
            e.prepare()?;
        }
        if stamp()? != initial {
            return Err("file changed".into());
        }
        times.push(t.elapsed().as_secs_f64() * 1000.);
    }
    let t = Instant::now();
    let ids = e.finish()?;
    times.push(t.elapsed().as_secs_f64() * 1000.);
    println!("!{:?} {}", times, e.fallbacks);
    let mut out = io::BufWriter::new(io::stdout().lock());
    for id in ids {
        out.write_all(&id.to_le_bytes())
            .map_err(|e| e.to_string())?
    }
    out.flush().map_err(|e| e.to_string())
}

#[cfg(target_arch = "wasm32")]
mod web {
    use super::*;
    #[derive(Default)]
    struct Session {
        job: Option<Engine>,
        input: Vec<u8>,
        error: String,
        ids: Vec<u32>,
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
    fn step(s: &mut Session, op: i32) -> Result<i32, String> {
        let text = || std::str::from_utf8(&s.input).map_err(|e| e.to_string());
        if op == 0 {
            s.job = Some(Engine::new(text()?)?);
            s.ids.clear();
            return Ok(0);
        }
        let e = s.job.as_mut().ok_or("missing job")?;
        match op {
            1 => e.first(&s.input)?,
            2 => e.prepare()?,
            3 => {
                e.feed(&s.input)?;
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
                _ => {
                    let e = s.job.as_ref().unwrap();
                    match kind {
                        3 => e.request.as_ptr() as usize,
                        4 => e.length,
                        5 => e.object as usize,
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
    fn empty_containers_are_valid() {
        for s in ["[]", "{}"] {
            let mut j = job(json!({"lang":"lua"}), s).unwrap();
            assert!(j.finish().unwrap().is_empty())
        }
    }
}
