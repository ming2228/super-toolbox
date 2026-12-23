mod dependency;
mod download;
mod expr;
mod source;
mod search;
mod worker;
use super::{files, jdwp::Vm, logs::Redactor, Input, Manager, Snapshot};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    net::TcpListener,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, LazyLock, Mutex, Weak},
    time::{Duration, Instant},
};
type Reply = Result<Value, String>;
type Command = (Value, mpsc::SyncSender<Reply>);
static MANAGERS: LazyLock<Mutex<BTreeMap<PathBuf, Weak<Manager>>>> =
    LazyLock::new(Default::default);
pub(super) fn register(data: &Path, m: &Arc<Manager>) {
    let mut map = MANAGERS.lock().unwrap();
    map.retain(|_, m| m.strong_count() > 0);
    map.insert(data.into(), Arc::downgrade(m));
}
pub(super) fn manager(data: &Path) -> Result<Arc<Manager>, String> {
    MANAGERS
        .lock()
        .unwrap()
        .get(data)
        .and_then(Weak::upgrade)
        .ok_or_else(|| "本机调试管理器不可用".into())
}
pub(crate) fn debug_mcp(data: &Path, input: Value) -> Reply {
    let manager = manager(data)?;
    tokio::runtime::Handle::try_current()
        .map_err(|_| "调试运行时不可用")?
        .block_on(manager.debug_action(input))
}
fn field<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
impl Manager {
    pub(super) async fn debug_action(&self, body: Value) -> Reply {
        let action = field(&body, "action");
        let id = field(&body, "id").to_string();
        if action == "list" {
            let list = self.execute("list", Input::default()).await?;
            return Ok(Value::Array(list["projects"].as_array().unwrap().iter().map(|p|json!({"id":p["id"],"name":p["name"],"project":Path::new(field(p,"root")).file_name(),"module":p["module"],"mainClass":p["mainClass"],"debug":p["debugRun"]["debug"],"debugStatus":p["debugRun"]["status"],"normalStatus":p["normalRun"]["status"],"status":p["status"]})).collect()));
        }
        if id.is_empty() {
            return Err("请指定运行配置 id".into());
        }
        let mut guard = self.projects.lock().await;
        if guard.is_none() {
            *guard = Some(self.load()?);
        }
        let p = guard.as_ref().unwrap();
        let entry = p
            .entries
            .get(&id)
            .filter(|e| p.roots.contains(&e.snapshot.root))
            .ok_or("未找到授权的运行配置")?;
        p.checked_root(&entry.snapshot.root)?;
        let control = entry.debug_run.1.clone();
        let snap = entry
            .debug_run
            .active_snapshot()
            .unwrap_or_else(|| entry.snapshot.clone());
        if action == "stop" {
            if !control.active() {
                return Err("此配置未开启调试".into());
            }
            entry.debug_run.stop()?;
            return Ok(json!(true));
        }
        if action == "logs" {
            return Ok(json!(entry
                .debug_run
                .lines(body["after"].as_u64().unwrap_or(0))));
        }
        if matches!(action, "setBreakpoint" | "clearBreakpoint") && !control.active() {
            return control.edit(&snap, &body, None);
        }
        if matches!(action, "sourceDependency" | "downloadSource") {
            let download = action == "downloadSource";
            let class = field(&body, "class").to_owned();
            if !source::valid_class(&class) {
                return Err("无效类名".into());
            }
            let (jdk, mvn, cp) = entry.debug_run.source_context();
            let Some(cp) = cp.filter(|_| control.active()) else {
                return if download { Err("请先启动调试".into()) } else { Ok(Value::Null) };
            };
            if download && (p.warnings.contains_key(&snap.root)
                || p.disk.get(&snap.root).map(AsRef::as_ref) != Some(&files::read(&snap.root)?))
            {
                return Err("项目配置已变化，请刷新后重试".into());
            }
            drop(guard);
            return download::handle(snap, class, cp, jdk, mvn, download).await;
        }
        if matches!(action, "source" | "sources" | "search") {
            let (jdk, _, cp) = if action == "source" && !field(&body, "class").is_empty() {
                entry.debug_run.source_context()
            } else {
                (None, None, None)
            };
            drop(guard);
            return tokio::task::spawn_blocking(move || {
                if field(&body, "action") == "search" {
                    search::find(&snap, &body)
                } else {
                    source::source(&snap, &body, jdk.as_deref(), cp.as_deref())
                }
            }).await.map_err(|_| "源码读取任务中断")?;
        }
        drop(guard);
        if action == "start" {
            return self
                .execute(
                    "startDebug",
                    Input {
                        id,
                        ..Default::default()
                    },
                )
                .await;
        }
        if matches!(action, "state" | "wait" | "breakpoints" | "snapshots") {
            if action == "wait" {
                let end = Instant::now()
                    + Duration::from_millis(body["timeoutMs"].as_u64().unwrap_or(2000).min(3000));
                while Instant::now() < end
                    && control.active()
                    && control.0.lock().unwrap().seq <= body["after"].as_u64().unwrap_or(0)
                {
                    tokio::time::sleep(Duration::from_millis(80)).await;
                }
            }
            return control.view(&snap, action);
        }
        tokio::task::spawn_blocking(move || control.send(body))
            .await
            .map_err(|_| "调试任务中断")?
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Breakpoint {
    class: String,
    line: i32,
    kind: String,
    #[serde(default)]
    condition: String,
    #[serde(default)]
    message: String,
}
fn read(s: &Snapshot) -> Result<Vec<Breakpoint>, String> {
    let points: Vec<Breakpoint> =
        serde_json::from_slice(&files::breakpoints(&s.root, &s.id, None)?)
            .map_err(|_| "本机断点文件损坏")?;
    if points.len() > 128 || points.iter().any(|b| !b.valid()) {
        return Err("本机断点配置无效".into());
    }
    Ok(points)
}
impl Breakpoint {
    fn valid(&self) -> bool {
        source::valid_class(&self.class)
            && self.line > 0
            && matches!(self.kind.as_str(), "pause" | "log" | "snapshot")
            && self.condition.len() <= 512
            && self.message.len() <= 1024
    }
}
#[derive(Default)]
struct State {
    generation: u64,
    status: Option<&'static str>,
    error: Option<String>,
    thread: Option<String>,
    deadline: Option<Instant>,
    points: Option<Vec<Breakpoint>>,
    bindings: BTreeMap<String, &'static str>,
    seq: u64,
    pause_id: u64,
    events: VecDeque<Value>,
    tx: Option<mpsc::SyncSender<Command>>,
}
impl State {
    fn event(&mut self, text: &str, mut v: Value) {
        self.seq += 1;
        v["seq"] = json!(self.seq);
        v["text"] = json!(text.chars().take(2048).collect::<String>());
        if self.events.len() >= 40 {
            self.events.pop_front();
        }
        self.events.push_back(v);
    }
    fn paused(&mut self, thread: String) {
        self.status = Some("paused");
        self.thread = Some(thread);
        self.deadline = Some(Instant::now() + Duration::from_secs(120));
        self.pause_id += 1;
    }
    fn running(&mut self) {
        self.status = Some("running");
        self.thread = None;
        self.deadline = None;
    }
    fn active(&self) -> bool {
        matches!(self.status, Some("starting" | "running" | "paused"))
    }
}
#[derive(Default, Clone)]
pub(super) struct Control(Arc<Mutex<State>>);
impl Control {
    pub(super) fn paused(&self) -> bool {
        self.0.lock().unwrap().status == Some("paused")
    }
    fn active(&self) -> bool {
        self.0.lock().unwrap().active()
    }
    fn view(&self, s: &Snapshot, action: &str) -> Reply {
        let mut st = self.0.lock().unwrap();
        if st.points.is_none() {
            st.points = Some(read(s)?);
        }
        if action == "breakpoints" {
            return Ok(json!(st.points));
        }
        if action == "snapshots" {
            return Ok(json!(st
                .events
                .iter()
                .filter(|v| v.get("variables").is_some())
                .collect::<Vec<_>>()));
        }
        Ok(
            json!({"status":st.status.unwrap_or("idle"),"seq":st.seq,"pauseId":st.pause_id,"thread":st.thread,"error":st.error,"events":st.events,"breakpoints":st.points,"bindings":st.bindings,"remaining":st.deadline.map(|t|t.saturating_duration_since(Instant::now()).as_secs())}),
        )
    }
    fn edit(&self, s: &Snapshot, input: &Value, mut vm: Option<&mut Vm>) -> Reply {
        let b = Breakpoint {
            class: field(input, "class").into(),
            line: input["line"]
                .as_i64()
                .and_then(|i| i.try_into().ok())
                .unwrap_or_default(),
            kind: input["kind"].as_str().unwrap_or("pause").into(),
            condition: field(input, "condition").trim().into(),
            message: field(input, "message").into(),
        };
        if !b.valid() {
            return Err("断点类名、行号、类型或内容无效".into());
        }
        let mut points = read(s)?;
        let existed = points
            .iter()
            .any(|p| p.class == b.class && p.line == b.line);
        let add = field(input, "action") == "setBreakpoint";
        points.retain(|p| p.class != b.class || p.line != b.line);
        if add {
            if points.len() >= 128 {
                return Err("最多 128 个断点".into());
            }
            points.push(b.clone());
        }
        if let Some(v) = vm.as_mut() {
            if add && !existed {
                v.set(&b.class, b.line)?;
            } else if !add && existed {
                v.clear(&b.class, b.line)?;
            }
        }
        let bytes = serde_json::to_vec_pretty(&points).map_err(|_| "断点保存失败")?;
        if let Err(e) = files::breakpoints(&s.root, &s.id, Some(&bytes)) {
            if let Some(v) = vm {
                if add && !existed {
                    let _ = v.clear(&b.class, b.line);
                } else if !add && existed {
                    let _ = v.set(&b.class, b.line);
                }
            }
            return Err(e);
        }
        self.0.lock().unwrap().points = Some(points);
        Ok(json!(true))
    }
    pub(super) fn prepare(&self, s: &Snapshot) -> Result<(), String> {
        let points = read(s)?;
        let mut st = self.0.lock().unwrap();
        st.generation += 1;
        st.points = Some(points);
        st.bindings.clear();
        st.status = Some("starting");
        st.error = None;
        st.events.clear();
        st.event("正在准备调试", json!({}));
        Ok(())
    }
    pub(super) fn finish(&self, error: Option<&str>) {
        let mut st = self.0.lock().unwrap();
        st.generation += 1;
        st.tx = None;
        st.bindings.clear();
        st.deadline = None;
        st.thread = None;
        if let Some(err) = error {
            st.error = Some(err.into());
            st.status = Some("failed");
        } else {
            st.status = Some("idle");
            st.error = None;
        }
        st.event("调试已结束", json!({}));
    }
    fn send(&self, input: Value) -> Reply {
        let tx = self.0.lock().unwrap().tx.clone().ok_or("调试器尚未连接")?;
        let (reply, recv) = mpsc::sync_channel(1);
        tx.try_send((input, reply))
            .map_err(|_| "调试器忙或已断开")?;
        recv.recv_timeout(Duration::from_secs(10))
            .map_err(|_| "调试请求超时或已断开")?
    }
    pub(super) fn listen(&self, s: &Snapshot, mask: Arc<Redactor>) -> Result<u16, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "无法分配调试端口")?;
        let port = listener.local_addr().map_err(|_| "端口不可用")?.port();
        listener.set_nonblocking(true).map_err(|_| "监听失败")?;
        let control = self.clone();
        let snap = s.clone();
        let generation = self.0.lock().unwrap().generation;
        std::thread::Builder::new()
            .name("java-debug".into())
            .spawn(move || {
                let result = worker::drive(&control, generation, listener, &snap, mask);
                let mut st = control.0.lock().unwrap();
                if st.generation == generation {
                    st.tx = None;
                    st.bindings.clear();
                    st.deadline = None;
                    st.thread = None;
                    if let Err(reason) = result {
                        st.status = Some("failed");
                        st.event(&reason, json!({}));
                        st.error = Some(reason);
                    }
                }
            })
            .map_err(|_| "调试线程创建失败")?;
        Ok(port)
    }
}
