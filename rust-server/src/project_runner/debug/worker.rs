use super::super::{
    build,
    jdwp::{Hit, StepFilter},
};
use super::*;
use std::{collections::HashSet, thread, time::Duration};

struct Engine<'a> {
    control: &'a Control,
    snap: &'a Snapshot,
    mask: Arc<Redactor>,
    vm: Vm,
    objects: HashSet<String>,
    generation: u64,
}

pub(super) fn drive(
    control: &Control,
    generation: u64,
    listener: TcpListener,
    snap: &Snapshot,
    mask: Arc<Redactor>,
) -> Result<(), String> {
    let end = Instant::now() + Duration::from_secs(30);
    let stream = loop {
        if control.0.lock().unwrap().generation != generation {
            return Ok(());
        }
        match listener.accept() {
            Ok((s, addr)) if addr.ip().is_loopback() => break s,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < end => {
                thread::sleep(Duration::from_millis(20))
            }
            _ => return Err("等待本机 JVM 连接超时".into()),
        }
    };
    drop(listener);
    let mut vm = Vm::connect(stream)?;
    if let Ok(cp) = build::classpath(snap) {
        vm.outputs = std::env::split_paths(&cp)
            .filter(|p| p.ends_with("target/classes"))
            .filter_map(|p| p.canonicalize().ok())
            .filter(|p| p.starts_with(&snap.root))
            .collect();
    }
    let points = control.0.lock().unwrap().points.clone().unwrap_or_default();
    for point in points {
        if let Err(e) = vm.set(&point.class, point.line) {
            control.0.lock().unwrap().event(&e, json!({}));
        }
    }
    let (tx, rx) = mpsc::sync_channel(16);
    vm.resume()?;
    {
        let mut state = control.0.lock().unwrap();
        if state.generation != generation {
            return Ok(());
        }
        state.tx = Some(tx);
        state.bindings = vm.take_bindings().unwrap_or_default();
        state.running();
        state.event("JVM 已连接", json!({}));
    }
    let mut engine = Engine {
        control,
        snap,
        mask,
        vm,
        objects: HashSet::new(),
        generation,
    };
    let result = engine.serve(rx);
    let _ = engine.vm.resume();
    result
}

impl Engine<'_> {
    fn sync_bindings(&mut self) {
        if let Some(bindings) = self.vm.take_bindings() {
            let mut st = self.state();
            if st.generation == self.generation {
                st.bindings = bindings;
            }
        }
        for warning in self.vm.warnings() {
            self.state().event(&warning, json!({}));
        }
    }
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.control.0.lock().unwrap()
    }
    fn serve(&mut self, rx: mpsc::Receiver<Command>) -> Result<(), String> {
        loop {
            if self.state().generation != self.generation {
                return Ok(());
            }
            let paused = self.state().deadline;
            if let Some(deadline) = paused {
                if Instant::now() >= deadline {
                    self.resume(None)?;
                    self.state()
                        .event("暂停超过 120 秒，已自动恢复执行", json!({}));
                    continue;
                }
            } else {
                let hit = self.vm.poll()?;
                self.sync_bindings();
                if let Some(hit) = hit {
                    self.hit(hit)?;
                }
            }
            let wait = if paused.is_some() {
                Duration::from_millis(50)
            } else {
                Duration::ZERO
            };
            if let Ok((cmd, tx)) = rx.recv_timeout(wait) {
                if self.state().generation != self.generation {
                    return Ok(());
                }
                let result = self.handle(cmd);
                self.sync_bindings();
                let _ = tx.send(result);
            }
        }
    }
    fn clean(&mut self, mut rows: Value) -> Reply {
        for row in rows.as_array_mut().ok_or("变量读取失败")? {
            let original = field(row, "value");
            let filtered = self.mask.debug_value(field(row, "name"), original);
            if filtered != original || self.objects.len() >= 4096 {
                row.as_object_mut().unwrap().remove("objectId");
            } else if let Some(id) = row["objectId"].as_str() {
                self.objects.insert(id.to_owned());
            }
            row["name"] = json!(self.mask.debug_value("", field(row, "name")));
            row["value"] = json!(filtered.chars().take(2048).collect::<String>());
        }
        Ok(rows)
    }
    fn variables(&mut self, thread: &str, frame: &str) -> Reply {
        let vars = self.vm.variables(thread, frame)?;
        self.clean(vars)
    }
    fn expand(&mut self, id: &str, offset: i32) -> Reply {
        if !self.objects.contains(id) {
            return Err("对象未公开或已过期，请重新读取变量".into());
        }
        let rows = self.vm.expand(id, offset)?;
        self.clean(rows)
    }
    fn object(&mut self, id: &str, depth: usize, budget: &mut usize) -> Reply {
        if depth == 0 || *budget == 0 {
            return Ok(json!("…"));
        }
        *budget -= 1;
        let rows = self.expand(id, 0)?;
        let mut data = json!({});
        for row in rows.as_array().unwrap() {
            let name = field(row, "name");
            data[name] = if let Some(child) = row["objectId"].as_str() {
                self.object(child, depth - 1, budget)?
            } else {
                row["value"].clone()
            };
        }
        Ok(data)
    }
    fn evaluate(&mut self, vars: &Value, text: &str) -> Reply {
        let mut remaining = 32;
        expr::eval(text, |path| {
            let mut rows = vars.clone();
            let mut result = Value::Null;
            for (i, name) in path.replace('[', ".[").split('.').enumerate() {
                if i > 0 {
                    if remaining == 0 {
                        return Err("字段访问过多".into());
                    }
                    remaining -= 1;
                    let index = name
                        .strip_prefix('[')
                        .and_then(|s| s.strip_suffix(']'))
                        .and_then(|s| s.parse::<i32>().ok())
                        .unwrap_or(0);
                    rows = self.expand(field(&result, "objectId"), index)?;
                }
                result = rows
                    .as_array()
                    .and_then(|a| a.iter().find(|v| v["name"] == name))
                    .cloned()
                    .ok_or_else(|| format!("找不到变量或字段 {name}"))?;
            }
            Ok(result)
        })
    }
    fn resume(&mut self, step: Option<&Value>) -> Result<(), String> {
        if let Some(input) = step {
            let thread = self.state().thread.clone().unwrap_or_default();
            self.vm.step(
                &thread,
                field(input, "kind"),
                StepFilter {
                    skip_jdk: input["skipJdk"] == true,
                    skip_dependencies: input["skipDependencies"] == true,
                },
            )?
        } else {
            self.vm.resume()?
        }
        self.objects.clear();
        self.state().running();
        Ok(())
    }
    fn capture(&self, vars: &Value, frames: &Value, mut event: Value) {
        let mut copy = vars
            .as_array()
            .unwrap()
            .iter()
            .take(64)
            .cloned()
            .collect::<Vec<_>>();
        for v in &mut copy {
            v.as_object_mut().unwrap().remove("objectId");
            v["value"] = json!(field(v, "value").chars().take(256).collect::<String>());
        }
        event["variables"] = json!(copy);
        event["frames"] = json!(frames
            .as_array()
            .unwrap()
            .iter()
            .take(16)
            .collect::<Vec<_>>());
        self.state().event("调试快照", event);
    }
    fn hit(&mut self, h: Hit) -> Result<(), String> {
        self.objects.clear();
        let point = self
            .state()
            .points
            .as_ref()
            .and_then(|p| p.iter().find(|b| b.class == h.class && b.line == h.line))
            .cloned();
        let event = json!({"class":h.class,"line":h.line,"thread":h.thread});
        if let Some(b) = point.filter(|_| !h.step) {
            if b.kind != "pause" || !b.condition.is_empty() {
                match self.process_point(&b, &h, event.clone()) {
                    Ok(false) => return self.resume(None),
                    Err(err) => {
                        self.state().event(&err, event.clone());
                        if b.kind != "pause" {
                            return self.resume(None);
                        }
                    }
                    _ => {}
                }
            }
        } else if !h.step {
            return self.resume(None);
        }
        let mut state = self.state();
        state.paused(h.thread);
        state.event(
            if h.step {
                "单步完成"
            } else {
                "命中断点"
            },
            event,
        );
        Ok(())
    }
    fn process_point(&mut self, b: &Breakpoint, h: &Hit, event: Value) -> Result<bool, String> {
        let frames = self.vm.frames(&h.thread)?;
        let vars = self.variables(&h.thread, field(&frames[0], "id"))?;
        if !b.condition.is_empty() {
            let result = self.evaluate(&vars, &b.condition)?;
            if result["type"] != "boolean" {
                return Err("断点条件须为布尔值".into());
            }
            if result["value"] != "true" {
                return Ok(false);
            }
        }
        match b.kind.as_str() {
            "snapshot" => self.capture(&vars, &frames, event),
            "log" => {
                let mut line = String::new();
                let mut rest = b.message.as_str();
                while let Some((prefix, tail)) = rest.split_once("\u{24}{") {
                    let (code, next) = tail.split_once('}').ok_or("模板缺少右括号")?;
                    line.push_str(prefix);
                    line.push_str(field(&self.evaluate(&vars, code)?, "value"));
                    rest = next;
                    if line.len() > 2048 {
                        return Err("日志过长".into());
                    }
                }
                line.push_str(rest);
                let text = self.mask.debug_value("", &line);
                self.state().event(&format!("日志点 {text}"), event);
            }
            _ => return Ok(true),
        }
        Ok(false)
    }
    fn handle(&mut self, v: Value) -> Reply {
        let action = field(&v, "action");
        let thread = field(&v, "thread");
        let frame = field(&v, "frame");
        let paused = self.state().deadline.is_some();
        match action {
            "setBreakpoint" | "clearBreakpoint" => {
                return self.control.edit(self.snap, &v, Some(&mut self.vm))
            }
            "threads" => return self.vm.threads(),
            "hotSwap" => {
                let class = field(&v, "class");
                let bytes = source::bytecode(self.snap, class)?;
                self.vm.redefine(class, &bytes)?;
                self.objects.clear();
                let mut state = self.state();
                if paused {
                    state.pause_id += 1;
                }
                state.event(
                    "类热替换完成，当前栈帧可能仍在执行旧代码",
                    json!({"class":class}),
                );
            }
            "pause" if !paused => {
                self.vm.pause()?;
                let threads = self.vm.threads().unwrap_or(json!([]));
                let id = field(&threads[0], "id").to_owned();
                let mut state = self.state();
                state.paused(id);
                state.event("手动暂停", json!({}));
            }
            _ if !paused => return Err("请先暂停调试目标".into()),
            "resume" => self.resume(None)?,
            "step" => self.resume(Some(&v))?,
            "frames" => return self.vm.frames(thread),
            "variables" => return self.variables(thread, frame),
            "expand" => {
                return self.expand(
                    field(&v, "objectId"),
                    v["offset"].as_u64().unwrap_or(0).min(1_000_000) as i32,
                )
            }
            "json" => return self.object(field(&v, "objectId"), 3, &mut 20),
            "evaluate" => {
                let vars = self.variables(thread, frame)?;
                return self.evaluate(&vars, field(&v, "expression"));
            }
            "snapshot" => {
                let frames = self.vm.frames(thread)?;
                let vars = self.variables(thread, frame)?;
                let mut event = frames
                    .as_array()
                    .and_then(|a| a.iter().find(|f| f["id"] == frame))
                    .cloned()
                    .ok_or("栈帧无效")?;
                event["thread"] = json!(thread);
                self.capture(&vars, &frames, event);
            }
            _ => return Err("调试操作不可用".into()),
        }
        Ok(json!(true))
    }
}
