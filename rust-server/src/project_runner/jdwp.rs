// One blocking worker owns the connection and processes all VM commands.
mod values;
mod wire;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    net::TcpStream,
    path::PathBuf,
};
use wire::{Encode, Reply, Wire};
type Result<T> = std::result::Result<T, String>;

pub(super) struct Hit {
    pub thread: String,
    pub class: String,
    pub line: i32,
    pub step: bool,
}
struct Location {
    class: u64,
    method: u64,
    index: u64,
}
#[derive(Default)]
struct Breakpoints {
    prepare: i32,
    invalid: HashSet<i32>,
    // line -> (declaring type, request id), including different class loaders
    lines: HashMap<i32, Vec<(u64, i32)>>,
}
#[derive(Clone, Copy, Default)]
pub(super) struct StepFilter {
    pub skip_jdk: bool,
    pub skip_dependencies: bool,
}
const JDK_PACKAGES: &[&str] = &["java.", "javax.", "jdk.", "sun.", "com.sun."];

fn skip_class(class: &str, filter: StepFilter, outputs: &[PathBuf]) -> bool {
    let jdk = JDK_PACKAGES.iter().any(|prefix| class.starts_with(prefix));
    let skip = if jdk {
        filter.skip_jdk
    } else {
        filter.skip_dependencies && !outputs.is_empty()
    };
    if !skip {
        return false;
    }
    // Include nested classes, lambdas and proxies backed by a project class.
    let outer = class.split('$').next().unwrap_or_default();
    if outer.contains(['/', '\\', ':']) || outer.split('.').any(str::is_empty) {
        return false;
    }
    let file = outer.replace('.', "/") + ".class";
    !outputs.iter().any(|output| output.join(&file).is_file())
}
pub(super) struct Vm {
    w: Wire,
    breaks: HashMap<String, Breakpoints>,
    stepping: Option<i32>,
    filter: StepFilter,
    skipped: u8,
    pub(super) outputs: Vec<PathBuf>,
    bindings_changed: bool,
    warnings: Vec<String>,
}
fn name(signature: &str) -> String {
    let component = signature.trim_start_matches('[');
    let dimensions = (signature.len() - component.len()).min(255);
    let base = match component {
        "I" => "int",
        "Z" => "boolean",
        "B" => "byte",
        "C" => "char",
        "S" => "short",
        "J" => "long",
        "F" => "float",
        "D" => "double",
        s => s.strip_prefix('L').unwrap_or(s).trim_end_matches(';'),
    };
    base.replace('/', ".") + &"[]".repeat(dimensions)
}
fn parse_id(id: &str) -> Result<u64> {
    id.parse().map_err(|_| "无效的 JDWP ID".into())
}
fn arg(n: u64, size: usize) -> Vec<u8> {
    let mut b = vec![];
    b.id(n, size);
    b
}
impl Vm {
    pub(super) fn connect(stream: TcpStream) -> Result<Self> {
        let mut w = Wire::connect(stream)?;
        let mut start = w.event(true)?.ok_or("未收到 VMStart")?;
        if start.byte()? != 2 || start.int()? != 1 || start.byte()? != 90 {
            return Err("JVM 未在启动时暂停".into());
        }
        Ok(Self {
            w,
            breaks: HashMap::new(),
            stepping: None,
            filter: StepFilter::default(),
            skipped: 0,
            outputs: vec![],
            bindings_changed: false,
            warnings: vec![],
        })
    }
    pub(super) fn warnings(&mut self) -> Vec<String> {
        std::mem::take(&mut self.warnings)
    }
    pub(super) fn take_bindings(&mut self) -> Option<BTreeMap<String, &'static str>> {
        if !std::mem::take(&mut self.bindings_changed) {
            return None;
        }
        let mut bindings = BTreeMap::new();
        for (class, group) in &self.breaks {
            for (line, requests) in &group.lines {
                let status = if !requests.is_empty() {
                    "bound"
                } else if group.invalid.contains(line) {
                    "invalid"
                } else {
                    "pending"
                };
                bindings.insert(format!("{class}:{line}"), status);
            }
        }
        Some(bindings)
    }
    fn signature(&mut self, class: u64) -> Result<String> {
        self.w.call(2, 1, &arg(class, self.w.class))?.string()
    }
    fn loaded(&mut self, class: &str) -> Result<Vec<(u8, u64)>> {
        let mut b = vec![];
        b.string(&format!("L{};", class.replace('.', "/")));
        let mut r = self.w.call(1, 2, &b)?;
        let mut found = vec![];
        for _ in 0..r.count()? {
            let tag = r.byte()?;
            let id = r.id(self.w.class)?;
            if r.int()? & 2 != 0 {
                found.push((tag, id))
            }
        }
        Ok(found)
    }
    fn methods(&mut self, class: u64) -> Result<Vec<(u64, String, i32)>> {
        let mut r = self.w.call(2, 5, &arg(class, self.w.class))?;
        let mut methods = vec![];
        for _ in 0..r.count()? {
            let id = r.id(self.w.method)?;
            let method = r.string()?;
            r.string()?;
            let flags = r.int()?;
            methods.push((id, method, flags))
        }
        Ok(methods)
    }
    fn method_arg(&self, class: u64, method: u64) -> Vec<u8> {
        let mut b = arg(class, self.w.class);
        b.id(method, self.w.method);
        b
    }
    fn lines(&mut self, class: u64, method: u64) -> Result<Vec<(u64, i32)>> {
        let mut r = match self.w.call(6, 1, &self.method_arg(class, method)) {
            Err(s) if s == "JDWP 错误 101" || s == "JDWP 错误 511" => return Ok(vec![]),
            other => other?,
        };
        r.id(8)?;
        r.id(8)?;
        (0..r.count()?).map(|_| Ok((r.id(8)?, r.int()?))).collect()
    }
    fn clear_request(&mut self, kind: u8, id: i32) -> Result<()> {
        let mut b = vec![kind];
        b.int(id);
        self.w.call(15, 2, &b)?;
        Ok(())
    }
    fn bind(&mut self, class: &str, line: i32, tag: u8, id: u64) -> Result<()> {
        if self.breaks[class].lines[&line]
            .iter()
            .any(|(c, _)| *c == id)
        {
            return Ok(());
        }
        let mut locations = vec![];
        for (method, _, flags) in self.methods(id)? {
            // Native and abstract methods have no executable bytecode.
            if flags & 0x500 != 0 {
                continue;
            }
            if let Some((index, _)) = self
                .lines(id, method)?
                .into_iter()
                .find(|(_, n)| *n == line)
            {
                locations.push((method, index));
            }
        }
        if locations.is_empty() {
            // A later class loader or hot swap can still supply this line.
            let group = self.breaks.get_mut(class).unwrap();
            if group.lines[&line].is_empty() && group.invalid.insert(line) {
                self.bindings_changed = true;
                self.warnings.push(format!("{class}:{line} 没有可执行代码或缺少行号信息"));
            }
            return Ok(());
        }
        for (method, index) in locations {
            let mut b = vec![2, 2];
            b.int(1);
            b.extend([7, tag]);
            b.extend(self.method_arg(id, method));
            b.id(index, 8);
            let request = self.w.call(15, 1, &b)?.int()?;
            self.bindings_changed = true;
            self.breaks
                .get_mut(class)
                .unwrap()
                .lines
                .get_mut(&line)
                .unwrap()
                .push((id, request));
        }
        Ok(())
    }
    pub(super) fn set(&mut self, class: &str, line: i32) -> Result<()> {
        if class.is_empty() || class.contains('*') || line < 1 {
            return Err("断点位置无效".into());
        }
        if let Some(group) = self.breaks.get(class) {
            if group.lines.contains_key(&line) {
                return Ok(());
            }
        } else {
            // Subscribe before querying loaded classes to close the prepare race.
            let mut b = vec![8, 2];
            b.int(1);
            b.push(5);
            b.string(class);
            let prepare = self.w.call(15, 1, &b)?.int()?;
            self.breaks.insert(
                class.into(),
                Breakpoints {
                    prepare,
                    ..Default::default()
                },
            );
        }
        self.breaks
            .get_mut(class)
            .unwrap()
            .lines
            .insert(line, vec![]);
        self.bindings_changed = true;
        let result = self.loaded(class).and_then(|classes| {
            classes
                .into_iter()
                .try_for_each(|(tag, id)| self.bind(class, line, tag, id))
        });
        if result.is_err() {
            self.clear(class, line)?
        }
        result
    }
    pub(super) fn clear(&mut self, class: &str, line: i32) -> Result<()> {
        let Some(group) = self.breaks.get(class) else {
            return Ok(());
        };
        let Some(requests) = group.lines.get(&line) else {
            return Ok(());
        };
        let prepare = group.prepare;
        for (_, request) in requests.clone() {
            self.clear_request(2, request)?
        }
        if self.breaks[class].lines.len() == 1 {
            self.clear_request(8, prepare)?;
            self.breaks.remove(class);
        } else {
            let group = self.breaks.get_mut(class).unwrap();
            group.lines.remove(&line);
            group.invalid.remove(&line);
        }
        self.bindings_changed = true;
        Ok(())
    }
    fn location(&self, r: &mut Reply) -> Result<Location> {
        r.byte()?;
        Ok(Location {
            class: r.id(self.w.class)?,
            method: r.id(self.w.method)?,
            index: r.id(8)?,
        })
    }
    fn line(&mut self, loc: &Location) -> Result<i32> {
        if loc.index == u64::MAX || loc.method == 0 {
            return Ok(-1);
        }
        Ok(self
            .lines(loc.class, loc.method)?
            .into_iter()
            .rev()
            .find(|(i, _)| *i <= loc.index)
            .map_or(-1, |(_, line)| line))
    }
    pub(super) fn poll(&mut self) -> Result<Option<Hit>> {
        let Some(mut r) = self.w.event(false)? else {
            return Ok(None);
        };
        let policy = r.byte()?;
        let mut hit = None;
        for _ in 0..r.count()? {
            let kind = r.byte()?;
            let request = r.int()?;
            match kind {
                8 => {
                    r.id(self.w.object)?;
                    let tag = r.byte()?;
                    let id = r.id(self.w.class)?;
                    let class = name(&r.string()?);
                    r.int()?;
                    if let Some(group) = self.breaks.get(&class).filter(|g| g.prepare == request) {
                        for line in group.lines.keys().copied().collect::<Vec<_>>() {
                            if let Err(e) = self.bind(&class, line, tag, id) {
                                self.warnings.push(e)
                            }
                        }
                    }
                }
                1 | 2 => {
                    let thread = r.id(self.w.object)?.to_string();
                    let loc = self.location(&mut r)?;
                    if kind == 1 && (self.stepping != Some(request) || hit.is_some()) {
                        continue;
                    }
                    if kind == 2
                        && !self
                            .breaks
                            .values()
                            .any(|g| g.lines.values().flatten().any(|(_, req)| *req == request))
                    {
                        continue;
                    }
                    hit = Some(Hit {
                        thread,
                        class: name(&self.signature(loc.class)?),
                        line: self.line(&loc)?,
                        step: kind == 1,
                    })
                }
                99 => return Err("JVM 已退出".into()),
                _ => return Err(format!("不支持的 JDWP 事件 {kind}")),
            }
        }
        if let Some(h) = &hit {
            // Decide only after processing the composite so a breakpoint at the
            // same location always wins over a filtered step.
            if h.step && skip_class(&h.class, self.filter, &self.outputs) {
                if self.skipped < 64 {
                    self.skipped += 1;
                    self.request_step(&h.thread, "out", self.filter)?;
                    return Ok(None);
                }
                self.warnings.push("已连续跳过 64 个栈帧，暂停单步过滤".into());
            }
            self.cancel_step()?
        } else if policy == 2 {
            self.w.call(1, 9, &[])?;
        }
        Ok(hit)
    }
    fn cancel_step(&mut self) -> Result<()> {
        if let Some(id) = self.stepping {
            self.clear_request(1, id)?;
            self.stepping = None
        }
        Ok(())
    }
    pub(super) fn pause(&mut self) -> Result<()> {
        self.w.call(1, 8, &[])?;
        self.cancel_step()
    }
    pub(super) fn resume(&mut self) -> Result<()> {
        self.cancel_step()?;
        self.w.call(1, 9, &[])?;
        Ok(())
    }
    pub(super) fn step(&mut self, thread: &str, kind: &str, filter: StepFilter) -> Result<()> {
        self.skipped = 0;
        self.request_step(thread, kind, filter)
    }
    fn request_step(&mut self, thread: &str, kind: &str, filter: StepFilter) -> Result<()> {
        self.cancel_step()?;
        let depth = match kind {
            "into" => 0,
            "over" => 1,
            "out" => 2,
            _ => return Err("无效的单步操作".into()),
        };
        let mut b = vec![1, 2];
        let exclusions = JDK_PACKAGES
            .iter()
            .filter(|prefix| {
                if !filter.skip_jdk {
                    return false;
                }
                let path = prefix.replace('.', "/");
                !self.outputs.iter().any(|dir| dir.join(&path).is_dir())
            })
            .collect::<Vec<_>>();
        b.int(1 + exclusions.len() as i32);
        b.push(10);
        b.id(parse_id(thread)?, self.w.object);
        b.int(1);
        b.int(depth);
        for prefix in exclusions {
            b.push(6); // ClassExclude applies only to this single-step request.
            b.string(&format!("{prefix}*"));
        }
        self.filter = filter;
        self.stepping = Some(self.w.call(15, 1, &b)?.int()?);
        self.w.call(1, 9, &[])?;
        Ok(())
    }
    pub(super) fn threads(&mut self) -> Result<Value> {
        let mut r = self.w.call(1, 4, &[])?;
        let mut threads = vec![];
        for _ in 0..r.count()? {
            let id = r.id(self.w.object)?;
            let name = self.w.call(11, 1, &arg(id, self.w.object))?.string()?;
            threads.push(json!({"id":id.to_string(),"name":name}));
        }
        Ok(Value::Array(threads))
    }
    fn raw_frames(&mut self, thread: &str) -> Result<Vec<(u64, Location)>> {
        let mut b = arg(parse_id(thread)?, self.w.object);
        b.int(0);
        b.int(-1);
        let mut r = self.w.call(11, 6, &b)?;
        (0..r.count()?)
            .map(|_| Ok((r.id(self.w.frame)?, self.location(&mut r)?)))
            .collect()
    }
    pub(super) fn frames(&mut self, thread: &str) -> Result<Value> {
        let mut frames = vec![];
        for (id, loc) in self.raw_frames(thread)? {
            let class = name(&self.signature(loc.class)?);
            let method = self
                .methods(loc.class)?
                .into_iter()
                .find(|(id, _, _)| *id == loc.method)
                .map_or_else(|| "<native/obsolete>".into(), |(_, s, _)| s);
            frames.push(
                json!({"id":id.to_string(),"class":class,"method":method,"line":self.line(&loc)?}),
            );
        }
        Ok(Value::Array(frames))
    }
    pub(super) fn redefine(&mut self, class: &str, bytes: &[u8]) -> Result<()> {
        let loaded = self.loaded(class)?;
        if loaded.is_empty() {
            return Err(format!("{class} 尚未加载"));
        }
        let mut b = vec![];
        b.int(loaded.len() as i32);
        for (_, id) in &loaded {
            b.id(*id, self.w.class);
            b.int(bytes.len() as i32);
            b.extend(bytes)
        }
        self.w.call(1, 18, &b)?;
        // Redefinition invalidates old method IDs and clears VM breakpoints.
        if let Some(group) = self.breaks.get_mut(class) {
            group.invalid.clear();
            self.bindings_changed = true;
            for requests in group.lines.values_mut() {
                requests.clear()
            }
            for line in group.lines.keys().copied().collect::<Vec<_>>() {
                for &(tag, id) in &loaded {
                    if let Err(e) = self.bind(class, line, tag, id) {
                        self.warnings.push(e)
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
