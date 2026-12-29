use super::{
    build::{self, Cache, Goal},
    logs::{drain_batches, LogText, Mode, Redactor},
    Snapshot,
};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    env,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::{
    process::Command,
    sync::{oneshot, watch},
};

const LOG_BYTES: usize = 16 * 1024 * 1024;
static BUILDS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

// Disk writes and log redaction share two workers across all processes.
// The process supervisor and stop signals stay on the service runtime.
fn log_runtime() -> Result<&'static tokio::runtime::Runtime, &'static str> {
    static RUNTIME: std::sync::OnceLock<Result<tokio::runtime::Runtime, &'static str>> =
        std::sync::OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("project-log")
                .enable_all()
                .build()
                .map_err(|_| "无法启动项目日志线程")
        })
        .as_ref()
        .map_err(|e| *e)
}

async fn build_slot<'a>(
    slots: &'a tokio::sync::Semaphore,
    stop: &mut oneshot::Receiver<()>,
) -> Result<tokio::sync::SemaphorePermit<'a>, &'static str> {
    tokio::select! {
        biased;
        _ = stop => Err("已停止"),
        slot = slots.acquire() => slot.map_err(|_| "编译队列已关闭"),
    }
}

// Track only process groups created here. Desktop exit may terminate the async
// runtime before a future is dropped, so the App also invokes shutdown().
static CHILDREN: Mutex<std::collections::BTreeSet<u32>> =
    Mutex::new(std::collections::BTreeSet::new());
pub(super) struct OwnedChild {
    pid: u32,
    #[cfg(unix)]
    _registration: crate::guardian::Registration,
}
impl OwnedChild {
    fn register(pid: u32, #[cfg(unix)] registration: crate::guardian::Registration) -> Self {
        CHILDREN.lock().unwrap().insert(pid);
        Self {
            pid,
            #[cfg(unix)]
            _registration: registration,
        }
    }
}
#[cfg(unix)]
fn terminate_tree(pid: u32) {
    // A process group can outlive its leader (e.g. a Maven wrapper).
    unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
    }
}
#[cfg(windows)]
fn terminate_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    if let Some(root) = env::var_os("SystemRoot") {
        let _ = std::process::Command::new(PathBuf::from(root).join("System32/taskkill.exe"))
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x08000000)
            .output();
    }
}
// Command::spawn waits for exec. A short-lived thread registers the new group
// while the child waits inside pre_exec, so even a crash during spawn cannot
// release an unregistered Java/Maven process. Both sockets are close-on-exec.
#[cfg(unix)]
pub(super) fn spawn_guarded(
    mut cmd: Command,
) -> std::io::Result<(tokio::process::Child, OwnedChild)> {
    use std::{
        io::{self, Read, Write},
        os::{fd::AsRawFd, unix::net::UnixStream},
        thread,
    };

    let (mut parent, child) = UnixStream::pair()?;
    child.set_read_timeout(Some(Duration::from_secs(5)))?;
    let parent_fd = parent.as_raw_fd();
    cmd.process_group(0);
    // SAFETY: only async-signal-safe syscalls and stack values after fork.
    // Close our inherited parent endpoint so parent death immediately wakes
    // read; the timeout also covers concurrent forks retaining another copy.
    unsafe {
        cmd.pre_exec(move || {
            libc::close(parent_fd);
            let fd = child.as_raw_fd();
            let pid = libc::getpid().to_ne_bytes();
            let mut ready = 0u8;
            if libc::write(fd, pid.as_ptr().cast(), pid.len()) != pid.len() as isize
                || libc::read(fd, (&mut ready as *mut u8).cast(), 1) != 1
                || ready != 1
            {
                return Err(io::Error::from_raw_os_error(libc::ECANCELED));
            }
            Ok(())
        });
    }
    thread::scope(|scope| {
        let worker = thread::Builder::new().spawn_scoped(scope, move || {
            let mut bytes = [0; 4];
            parent.read_exact(&mut bytes)?;
            let pid = u32::from_ne_bytes(bytes);
            let registration = crate::guardian::Registration::group(pid)?;
            parent.write_all(&[1])?;
            Ok::<_, io::Error>(registration)
        })?;
        let result = cmd.spawn();
        // Release the captured socket even when spawn fails before pre_exec.
        drop(cmd);
        let registration = worker.join().map_err(|_| io::Error::other("guard failed"))?;
        let child = result?;
        let pid = child.id().ok_or_else(|| io::Error::other("child exited"))?;
        Ok((child, OwnedChild::register(pid, registration?)))
    })
}

impl Drop for OwnedChild {
    fn drop(&mut self) {
        if CHILDREN.lock().unwrap().remove(&self.pid) {
            #[cfg(unix)]
            terminate_tree(self.pid);
        }
    }
}
pub fn shutdown() {
    let mut children = CHILDREN.lock().unwrap();
    for pid in std::mem::take(&mut *children) {
        terminate_tree(pid);
    }
}

// A launch spans compilation, JVM startup and every restart. Checking child
// PIDs would miss the gaps between them and include unrelated Maven commands.
static DESKTOP_LAUNCHES: AtomicUsize = AtomicUsize::new(0);

pub fn has_desktop_project_runs() -> bool {
    DESKTOP_LAUNCHES.load(Ordering::Relaxed) != 0
}

struct DesktopLaunch;
impl DesktopLaunch {
    fn new() -> Self {
        DESKTOP_LAUNCHES.fetch_add(1, Ordering::Relaxed);
        Self
    }
}
impl Drop for DesktopLaunch {
    fn drop(&mut self) {
        DESKTOP_LAUNCHES.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Default, Clone)]
pub(super) struct Run(Arc<Mutex<Live>>, pub(super) super::debug::Control);
// The Maven process belongs to the build, not to the first launch.
// Each mode keeps its own launch snapshot, cancellation channel and JVM.
pub(super) struct SharedBuild {
    worker: Run,
    inputs: [u8; 32],
    waiters: AtomicUsize,
    result: watch::Receiver<Option<Result<String, &'static str>>>,
}

impl SharedBuild {
    fn start(project: Arc<Snapshot>, cache: Cache) -> Arc<Self> {
        let worker = Run::default();
        let mut cancel = worker.0.lock().unwrap().prepare(true);
        let (tx, result) = watch::channel(None);
        let job = Arc::new(Self {
            worker: worker.clone(),
            inputs: cache.inputs,
            waiters: AtomicUsize::new(1),
            result,
        });
        tokio::spawn(async move {
            let mask = Arc::new(Redactor::new(&project.config));
            let outcome = worker
                .cycle(&project, Goal::Compile, &cache, false, &mut cancel, mask)
                .await
                .and_then(|_| {
                    worker
                        .0
                        .lock()
                        .unwrap()
                        .classpath
                        .take()
                        .ok_or("未生成启动类路径")
                });
            let _ = tx.send(Some(outcome));
        });
        job
    }

    async fn wait(&self, run: &Run, stop: &mut oneshot::Receiver<()>) -> Result<(), &'static str> {
        let mut result = self.result.clone();
        // Replay the existing tail once, then forward each line as it arrives.
        // Lock order is worker -> subscriber. A cancelled subscriber may later
        // reuse the same Live, so delivery is bound to this launch generation.
        {
            let mut worker = self.worker.0.lock().unwrap();
            let mut s = run.0.lock().unwrap();
            for (_, stream, line) in &worker.buffer {
                s.push_log(stream, line.clone());
            }
            worker
                .listeners
                .push((Arc::downgrade(&run.0), s.generation.clone()));
        }
        loop {
            let done = result.borrow_and_update().clone();
            let (pid, code) = {
                let worker = self.worker.0.lock().unwrap();
                (worker.pid, worker.code)
            };
            {
                let mut s = run.0.lock().unwrap();
                s.pid = pid;
                s.code = code;
                if let Some(outcome) = done {
                    if s.status == Some("stopping") {
                        return Err("已停止");
                    }
                    s.classpath = Some(outcome?);
                    s.status = Some("starting");
                    s.operation = None;
                    s.build = None;
                    return Ok(());
                }
            }
            tokio::select! {
                _ = &mut *stop => {
                    if self.waiters.fetch_sub(1, Ordering::AcqRel) == 1 {
                        let _ = self.worker.stop();
                        // Keep the project busy until the process group exits.
                        let _ = result.wait_for(Option::is_some).await;
                    }
                    return Err("已停止");
                }
                changed = result.changed() => changed.map_err(|_| "编译任务异常退出")?,
                _ = tokio::time::sleep(Duration::from_millis(80)) => {}
            }
        }
    }
}

// Only keep the latest filter's matching sequence numbers, never a copy of the logs.
#[derive(Default)]
struct LogMatches {
    query: zeroize::Zeroizing<String>,
    mode: Mode,
    through: u64,
    hits: VecDeque<u64>,
}

impl LogMatches {
    fn update(&mut self, buffer: &VecDeque<(u64, &'static str, LogText)>, query: &str, mode: Mode) {
        if self.mode != mode || self.query.as_str() != query {
            *self = Self {
                query: zeroize::Zeroizing::new(query.to_owned()),
                mode,
                ..Self::default()
            };
        }
        let Some(first) = buffer.front() else {
            self.hits.clear();
            return;
        };
        while self.hits.front().is_some_and(|seq| *seq < first.0) {
            self.hits.pop_front();
        }
        let start = buffer.partition_point(|row| row.0 <= self.through);
        for (seq, _, line) in buffer.range(start..) {
            if line.get(mode).to_lowercase().contains(query) {
                self.hits.push_back(*seq);
            }
            self.through = *seq;
        }
    }
}

#[derive(Default)]
struct Live {
    listeners: Vec<(std::sync::Weak<Mutex<Live>>, String)>,
    writer: Option<super::journal::Journal>,
    memory_only: bool,
    generation: String,
    disk_error: Option<&'static str>,
    force: Option<oneshot::Sender<()>>,
    forcing: bool,
    stopping_since: Option<Instant>,
    cancelling: Option<&'static str>,
    build: Option<Arc<SharedBuild>>,
    status: Option<&'static str>,
    pid: Option<u32>,
    ready: bool,
    spawned_at: Option<Instant>,
    spring_boot: bool,
    code: Option<i32>,
    seq: u64,
    buffer: VecDeque<(u64, &'static str, LogText)>,
    matches: LogMatches,
    bytes: usize,
    classpath: Option<String>,
    operation: Option<&'static str>,
    artifacts: Vec<PathBuf>,
    cancel: Option<oneshot::Sender<()>>,
    active_snapshot: Option<Arc<Snapshot>>,
    tools: Option<(PathBuf, Option<PathBuf>)>,
    restart: Option<(Arc<Snapshot>, Goal, Cache)>,
    debug: bool,
}
impl Live {
    fn new_log(&mut self, project: &Snapshot, debug: bool) -> Result<(), &'static str> {
        self.writer = None;
        let writer = super::journal::Journal::start(&project.root, debug, &project.id)?;
        self.reset_log(writer.generation().to_owned(), false);
        self.writer = Some(writer);
        Ok(())
    }
    fn reset_log(&mut self, generation: String, memory_only: bool) {
        self.generation = generation;
        self.memory_only = memory_only;
        self.disk_error = None;
        self.seq = 0;
        self.bytes = 0;
        self.buffer.clear();
        self.matches = LogMatches::default();
    }

    fn push(&mut self, stream: &'static str, text: String) {
        self.push_log(stream, text.into());
    }
    fn push_log(&mut self, stream: &'static str, log: LogText) {
        let text = log.get(Mode::Raw);
        if self.status == Some("running")
            && (text.contains(":: Spring Boot ::") || text.contains("org.springframework.boot."))
        {
            self.spring_boot = true;
        }
        if self.status == Some("running")
            && text.contains("Started ")
            && text.contains(" in ")
            && text.contains(" seconds")
        {
            self.ready = true;
        }
        self.listeners.retain(|(listener, generation)| {
            let Some(listener) = listener.upgrade() else {
                return false;
            };
            let mut live = listener.lock().unwrap();
            if live.generation != *generation || live.status != Some("compiling") {
                return false;
            }
            live.push_log(stream, log.clone());
            true
        });
        self.seq += 1;
        if let Some(writer) = self.writer.as_mut() {
            if let Err(reason) = writer.append(self.seq, stream, &log) {
                self.disk_error = Some(reason);
                self.writer = None;
            }
        }
        self.bytes += log.bytes();
        self.buffer.push_back((self.seq, stream, log));
        while self.buffer.len() > 3000 || self.bytes > LOG_BYTES {
            if let Some((_, _, s)) = self.buffer.pop_front() {
                self.bytes -= s.bytes();
            }
        }
    }
    // The JVM may already have a PID while Spring is initializing. A plain
    // main() has no readiness protocol, so only show its initial spawn phase.
    fn launching(&self) -> bool {
        self.status == Some("starting")
            || (self.status == Some("running")
                && !self.ready
                && self.spawned_at.is_some_and(|t| {
                    t.elapsed() < Duration::from_secs(if self.spring_boot { 120 } else { 1 })
                }))
    }
    fn busy(&self) -> bool {
        matches!(
            self.status,
            Some("compiling" | "starting" | "running" | "stopping")
        )
    }
    fn prepare(&mut self, build: bool) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        self.cancel = Some(tx);
        self.forcing = false;
        self.stopping_since = None;
        self.cancelling = None;
        self.status = Some(if build { "compiling" } else { "starting" });
        self.ready = false;
        self.spawned_at = None;
        self.spring_boot = false;
        self.code = None;
        if build {
            self.classpath = None;
        }
        rx
    }
}
impl Run {
    pub(super) fn active(&self) -> bool {
        self.0.lock().unwrap().busy()
    }
    pub(super) fn invalidate(&self) {
        let mut s = self.0.lock().unwrap();
        s.classpath = None;
        s.artifacts.clear();
    }
    pub(super) fn building(&self) -> bool {
        let s = self.0.lock().unwrap();
        matches!(s.status, Some("compiling" | "stopping"))
    }
    pub(super) fn uses_tool(&self, directory: &Path) -> bool {
        let s = self.0.lock().unwrap();
        let uses = |jdk: &Path, mvn: Option<&Path>| {
            jdk.starts_with(directory) || mvn.is_some_and(|p| p.starts_with(directory))
        };
        s.tools
            .as_ref()
            .is_some_and(|(jdk, mvn)| uses(jdk, mvn.as_deref()))
            || s.restart
                .as_ref()
                .is_some_and(|(_, _, cache)| uses(&cache.jdk, cache.maven.as_deref()))
    }
    pub(super) fn source_context(&self) -> (Option<PathBuf>, Option<PathBuf>, Option<String>) {
        let s = self.0.lock().unwrap();
        let (jdk, mvn) = s.tools.clone().unzip();
        (jdk, mvn.flatten(), s.classpath.clone())
    }
    pub(super) fn active_snapshot(&self) -> Option<Arc<Snapshot>> {
        self.0.lock().unwrap().active_snapshot.clone()
    }
    pub(super) fn describe(&self, data: &mut Value, saved: &Snapshot) {
        let s = self.0.lock().unwrap();
        data["generation"] = json!(s.generation);
        data["stoppingMs"] = json!(s.stopping_since.map(|t| t.elapsed().as_millis() as u64));
        data["cancelling"] = json!(s.cancelling);
        data["forcing"] = json!(s.forcing);
        data["logError"] = json!(s.disk_error);
        data["launchRequested"] = json!(s.active_snapshot.is_some());
        if let Some(active) = &s.active_snapshot {
            data["activePort"] = json!(active.port);
            data["activeMainClass"] = json!(active.config.main_class);
            data["configChanged"] = json!(
                active.revision != saved.revision && active.differs_from_saved(saved, s.debug)
            );
        }
        data["debug"] = json!(s.debug && s.busy());
        data["status"] = json!(s.status.unwrap_or("idle"));
        data["pid"] = json!(s.pid);
        data["ready"] = json!(s.status == Some("running") && s.ready);
        let paused = s.debug && self.1.paused();
        data["paused"] = json!(paused);
        data["springBoot"] = json!(s.spring_boot);
        data["launching"] = json!(s.launching() && !paused);
        data["restarting"] = json!(s.restart.is_some());
        data["exitCode"] = json!(s.code);
        data["operation"] = json!(s.operation);
        data["artifacts"] = json!(s.artifacts);
        data["compiled"] = json!(s.classpath.is_some());
    }
    pub(super) fn page(
        &self,
        root: &Path,
        debug: bool,
        input: &super::Input,
    ) -> Result<Value, String> {
        let after = input.after.unwrap_or(0);
        let limit = input.limit.unwrap_or(1000).clamp(1, 1000);
        let before = input
            .before
            .or_else(|| input.after.is_none().then_some(u64::MAX));
        let until = input.until.unwrap_or(u64::MAX);
        let mode = input.log_mode;
        let query = input.query.trim().to_lowercase();
        let memory = |s: &mut Live| {
            let filtered = !query.is_empty();
            if filtered {
                s.matches.update(&s.buffer, &query, mode);
            }
            let first_match = if filtered {
                s.matches.hits.front().copied()
            } else {
                s.buffer.front().map(|row| row.0)
            };
            let start = s.buffer.partition_point(|row| row.0 <= after);
            let matches = s
                .buffer
                .range(start..)
                .take_while(|row| row.0 <= until)
                .filter(|row| !filtered || s.matches.hits.binary_search(&row.0).is_ok());
            let mut lines = VecDeque::new();
            let mut older = first_match.is_some_and(|seq| seq <= after.min(until));
            let mut newer = false;
            for (seq, stream, text) in matches {
                if before.is_some_and(|end| *seq >= end) {
                    newer = true;
                    break;
                }
                if lines.len() == limit {
                    if before.is_none() {
                        newer = true;
                        break;
                    }
                    older = true;
                    lines.pop_front();
                }
                lines.push_back((*seq, stream, text));
            }
            if query.is_empty()
                && !s.memory_only
                && s.disk_error.is_none()
                && !s.generation.is_empty()
                && lines.front().is_some_and(|l| l.0 > 1)
            {
                older = true;
            }
            let lines = lines
                .into_iter()
                .map(|(seq, stream, text)| json!({"seq":seq,"stream":stream,"text":text.get(mode)}))
                .collect::<Vec<_>>();
            json!({"generation":s.generation,"latest":s.seq,"lines":lines,"hasOlder":older,"hasNewer":newer})
        };
        {
            let mut s = self.0.lock().unwrap();
            let first = s.buffer.front().map_or(1, |l| l.0);
            let end = before
                .unwrap_or(u64::MAX)
                .saturating_sub(1)
                .min(until)
                .min(s.seq);
            let covered = if before.is_some() {
                end >= first && end - first + 1 >= limit as u64
            } else {
                after >= first - 1
            };
            if s.memory_only
                || s.disk_error.is_some()
                || (s.seq > 0 && (first == 1 || query.is_empty() && covered))
            {
                return Ok(memory(&mut s));
            }
        }
        if let Some(page) = super::journal::read(
            root,
            debug,
            &input.id,
            after,
            before,
            input.until,
            &query,
            mode,
            limit,
        )? {
            return serde_json::to_value(page).map_err(|_| "读取日志失败".into());
        }
        Ok(memory(&mut self.0.lock().unwrap()))
    }

    pub(super) fn lines(&self, after: u64) -> Vec<Value> {
        self.view_lines(after, None, Mode::Strict)
    }
    pub(super) fn view_lines(&self, after: u64, until: Option<u64>, mode: Mode) -> Vec<Value> {
        let s = self.0.lock().unwrap();
        s.buffer
            .iter()
            .filter(|(seq, _, _)| *seq > after && until.is_none_or(|last| *seq <= last))
            .take(1000)
            .map(|(seq, stream, text)| json!({"seq":seq,"stream":stream,"text":text.get(mode)}))
            .collect()
    }
    fn log(&self, text: &str) {
        self.0.lock().unwrap().push("system", text.to_owned())
    }

    pub(super) fn stop(&self) -> Result<(), String> {
        let mut s = self.0.lock().unwrap();
        if !s.busy() {
            return Err("项目未运行".into());
        }
        if s.status == Some("stopping") {
            return Err("已请求停止，如需立即终止请使用强制停止".into());
        }
        s.restart = None;
        s.cancelling = if s.status == Some("compiling") {
            Some("compile")
        } else if s.launching() && !(s.debug && self.1.paused()) {
            Some("start")
        } else {
            None
        };
        s.stopping_since = Some(Instant::now());
        s.status = Some("stopping");
        if let Some(tx) = s.cancel.take() {
            let _ = tx.send(());
        }
        Ok(())
    }
    pub(super) fn force_stop(&self) -> Result<(), String> {
        let job = {
            let mut s = self.0.lock().unwrap();
            if s.status != Some("stopping") || s.forcing {
                return Err("当前没有等待停止的进程".into());
            }
            if let Some(tx) = s.force.take() {
                tx.send(()).map_err(|_| "进程已退出")?;
                s.forcing = true;
                return Ok(());
            }
            s.build.clone()
        };
        // Only the last cancelled subscriber may escalate a shared Maven stop.
        let job = job
            .filter(|j| j.waiters.load(Ordering::Acquire) == 0)
            .ok_or("进程正在退出")?;
        job.worker.force_stop()?;
        self.0.lock().unwrap().forcing = true;
        Ok(())
    }

    pub(super) fn shared_build(
        &self,
        cache: &Cache,
        project: &Snapshot,
    ) -> Option<Arc<SharedBuild>> {
        let s = self.0.lock().unwrap();
        let job = s.build.as_ref()?;
        (s.status == Some("compiling")
            && job.inputs == cache.inputs
            && s.active_snapshot.as_ref()?.config.build_log_encoding
                == project.config.build_log_encoding
            && s.active_snapshot.as_ref()?.config.main_class == project.config.main_class)
            .then(|| job.clone())
    }

    pub(super) fn begin(
        &self,
        project: Arc<Snapshot>,
        action: &str,
        desktop: bool,
        cache: Cache,
        cached: Result<String, &'static str>,
        shared: Option<Arc<SharedBuild>>,
    ) -> Result<(), String> {
        let goal = Goal::select(action, cached.is_ok());
        let build = goal != Goal::Cached;
        let mut s = self.0.lock().unwrap();
        if action == "restart" && s.status != Some("running") {
            return Err("只能重启运行中的项目".into());
        }
        if action != "restart" && s.busy() {
            return Err("项目正在运行或编译".into());
        }
        if action == "startDebug" {
            self.1.prepare(&project)?;
        }
        if matches!(action, "start" | "startDebug") {
            if let Err(reason) = s.new_log(&project, action == "startDebug") {
                if action == "startDebug" {
                    self.1.finish(Some(reason));
                }
                return Err(reason.into());
            }
        } else if action != "restart" {
            s.reset_log(super::new_revision(), true);
        }
        if shared.is_none() && matches!(action, "start" | "startDebug") {
            if let Err(reason) = cached {
                s.push("system", format!("编译缓存未命中 · {reason}"));
            }
        }
        let cached = cached.ok();
        if action == "restart" {
            s.classpath = cached;
            s.restart = Some((project, goal, cache));
            s.stopping_since = Some(Instant::now());
            s.status = Some("stopping");
            if let Some(tx) = s.cancel.take() {
                let _ = tx.send(());
            }
            return Ok(());
        }
        s.debug = action == "startDebug";
        let launch = action == "start" || s.debug;
        let desktop_launch = (desktop && launch).then(DesktopLaunch::new);
        if let Some(job) = shared {
            job.waiters.fetch_add(1, Ordering::AcqRel);
            s.build = Some(job);
            s.push("system", "共享同一启动配置正在执行的 Maven 编译".into());
        } else if build && launch {
            s.build = Some(SharedBuild::start(project.clone(), cache.clone()));
        }
        s.classpath = cached;
        s.operation = goal.name();
        if build {
            s.artifacts.clear();
        }
        let rx = s.prepare(build);
        let run = self.clone();
        s.tools = Some((cache.jdk.clone(), cache.maven.clone()));
        s.active_snapshot = launch.then(|| project.clone());
        tokio::spawn(async move {
            let _desktop_launch = desktop_launch;
            run.drive(project, goal, cache, launch, rx).await;
        });
        Ok(())
    }

    async fn drive(
        self,
        mut project: Arc<Snapshot>,
        mut goal: Goal,
        mut cache: Cache,
        launch: bool,
        mut cancel: oneshot::Receiver<()>,
    ) {
        loop {
            let guard = Arc::new(Redactor::new(&project.config));
            let job = self.0.lock().unwrap().build.clone();
            let outcome = async {
                if let Some(job) = job {
                    job.wait(&self, &mut cancel).await?;
                    goal = Goal::Cached;
                } else if goal == Goal::Cached {
                    self.log("编译缓存命中 · 复用编译缓存，跳过 Maven 编译");
                }
                self.cycle(&project, goal, &cache, launch, &mut cancel, guard)
                    .await
            }
            .await;
            let mut s = self.0.lock().unwrap();
            if s.debug {
                // Cancellation is an expected process exit on stop or restart.
                let failure = outcome
                    .as_ref()
                    .err()
                    .copied()
                    .filter(|_| s.status != Some("stopping"));
                self.1.finish(failure);
            }
            s.operation = None;
            s.pid = None;
            s.ready = false;
            s.cancel = None;
            s.force = None;
            s.forcing = false;
            s.stopping_since = None;
            s.cancelling = None;
            s.active_snapshot = None;
            s.tools = None;
            s.build = None;
            if s.status == Some("stopping") {
                s.push("system", "进程已停止".into());
                if let Some((next_project, next_goal, next_cache)) = s.restart.take() {
                    project = next_project;
                    goal = next_goal;
                    cache = next_cache;
                    let debug = s.debug;
                    if let Err(reason) = s.new_log(&project, debug) {
                        s.status = Some("failed");
                        s.push("system", reason.into());
                        break;
                    }
                    if s.debug && self.1.prepare(&project).is_err() {
                        s.writer = None;
                        s.status = Some("failed");
                        break;
                    }
                    s.tools = Some((cache.jdk.clone(), cache.maven.clone()));
                    s.active_snapshot = Some(project.clone());
                    s.operation = goal.name();
                    if goal == Goal::Compile {
                        s.build = Some(SharedBuild::start(project.clone(), cache.clone()));
                    }
                    cancel = s.prepare(goal != Goal::Cached);
                    continue;
                }
                s.status = Some("stopped");
            } else if let Err(message) = outcome {
                s.status = Some("failed");
                s.push("system", message.into());
            } else {
                s.status = Some("stopped");
                if launch {
                    s.push("system", "Java 进程正常退出".into());
                }
            }
            s.writer = None;
            break;
        }
    }

    async fn cycle(
        &self,
        p: &Snapshot,
        goal: Goal,
        cache: &Cache,
        launch: bool,
        stop: &mut oneshot::Receiver<()>,
        mask: Arc<Redactor>,
    ) -> Result<(), &'static str> {
        // Acquire before invalidating the cache and recheck paths after queuing.
        let slot = if goal != Goal::Cached {
            if BUILDS.available_permits() == 0 {
                self.log("正在等待 Maven 编译名额");
            }
            Some(build_slot(&BUILDS, stop).await?)
        } else {
            None
        };
        let c = &p.config;
        if p.root.canonicalize().ok().as_ref() != Some(&p.root)
            || ![p.root.join(&c.module), PathBuf::from(&c.work_dir)]
                .iter()
                .all(|d| d.canonicalize().is_ok_and(|d| d.starts_with(&p.root)))
        {
            return Err("项目路径已变更，请检查运行配置");
        }
        let jdk = &cache.jdk;
        let mode = if launch {
            c.shorten_command_line
                .resolve(super::environment::jdk_major(jdk))?
        } else {
            c.shorten_command_line
        };
        let classes = p.root.join(&c.module).join("target/classes");
        let main = classes.join(c.main_class.replace('.', "/") + ".class");
        if goal != Goal::Cached {
            cache.clear()?;
            self.log(match goal {
                Goal::Clean => "开始 Maven clean · 清除编译缓存",
                Goal::Recompile => "开始 Maven clean compile · 重新编译",
                Goal::Package => "开始 Maven package · 跳过测试",
                Goal::PackageTest => "开始 Maven package · 运行测试",
                _ => "开始 Maven 编译 · 使用独立的构建环境",
            });
            let mvn = cache.maven.as_ref().ok_or("请在项目运行中配置 Maven")?;
            let mut cmd = command(mvn, jdk, Some(mvn));
            cmd.current_dir(&p.root)
                .envs(&c.build_env)
                .env("MAVEN_SKIP_RC", "1")
                .args(["-B", "-ntp", "-Dstyle.color=never"]);
            if goal == Goal::PackageTest {
                cmd.args(["-DskipTests=false", "-Dmaven.test.skip=false"]);
            } else {
                cmd.arg("-DskipTests");
            }
            if goal != Goal::Clean {
                cmd.args([
                    "-Dmaven.compiler.debug=true",
                    "-Dmaven.compiler.debuglevel=lines,vars,source",
                ]);
            }
            if !c.settings.is_empty() {
                cmd.arg("-s").arg(&c.settings);
            }
            if c.module != "." {
                cmd.args(["-pl", &c.module, "-am"]);
            }
            if !c.profile.is_empty() {
                cmd.arg("-P").arg(&c.profile);
            }
            if goal.cleans() {
                cmd.arg("clean");
            }
            if goal == Goal::Clean {
                self.child(cmd, true, c.build_log_encoding, stop, mask)
                    .await?;
                self.log("编译缓存已清除");
                return Ok(());
            }
            // The reactor resolves sibling modules from target/classes without
            // installing private artifacts into the user's repository.
            cmd.args([
                if goal.package() { "package" } else { "compile" },
                "org.apache.maven.plugins:maven-dependency-plugin:3.1.2:build-classpath",
                "-DincludeScope=runtime",
                "-Dmdep.outputFile=target/super-toolbox-classpath.txt",
            ]);
            self.child(cmd, true, c.build_log_encoding, stop, mask.clone())
                .await?;
            if goal.package() {
                let files = build::artifacts(&p.root.join(&c.module).join("target"));
                self.log(if files.is_empty() {
                    "构建成功，默认 target 下未发现 JAR、WAR 或 EAR，请查看 Maven 日志"
                } else {
                    "构建成功"
                });
                self.0.lock().unwrap().artifacts = files;
            }
            let cp = match build::classpath(p) {
                Ok(cp) => cp,
                Err(_) if goal.package() => {
                    self.log("未生成可启动的编译缓存");
                    return Ok(());
                }
                Err(err) => return Err(err),
            };
            match cache.save(&p.root, &cp) {
                Ok(0) => {}
                Ok(count) => self.log(&format!(
                    "编译缓存已保存 · {count} 个模块未生成 classes 目录"
                )),
                Err(reason) => self.log(&format!("未保存编译缓存 · {reason}，下次启动将重新编译")),
            }
            self.0.lock().unwrap().classpath = Some(cp);
            if !goal.package() {
                self.log("编译完成");
            }
        }
        drop(slot);
        if !launch {
            return Ok(());
        }
        cache.check_revision(&p.root)?;
        if !main.is_file() {
            return Err("启动类已被清理，请重新编译");
        }
        let mut cmd = command(
            &jdk.join("bin").join(exe("java")),
            jdk,
            cache.maven.as_deref(),
        );
        cmd.current_dir(&c.work_dir)
            .envs(&c.run_env)
            .args(&c.vm_options);
        if self.0.lock().unwrap().debug {
            let port = self
                .1
                .listen(p, mask.clone())
                .map_err(|_| "无法启动本机调试监听")?;
            cmd.arg(format!(
                "-agentlib:jdwp=transport=dt_socket,server=n,suspend=y,address=127.0.0.1:{port}"
            ));
        }
        if !c.spring_profile.is_empty() {
            cmd.arg(format!("-Dspring.profiles.active={}", c.spring_profile));
        }
        let cp = self.0.lock().unwrap().classpath.clone().ok_or("请先编译")?;
        let _classpath_files = mode.attach(&mut cmd, &cp)?;
        cmd.arg(&c.main_class)
            .args(program_args(&c.args, p.port, &c.spring_profile));
        self.log(mode.label());
        self.child(cmd, false, c.run_log_encoding, stop, mask).await
    }

    async fn child(
        &self,
        mut cmd: Command,
        build: bool,
        encoding: super::logs::Encoding,
        stop: &mut oneshot::Receiver<()>,
        mask: Arc<Redactor>,
    ) -> Result<(), &'static str> {
        let logs = log_runtime()?.handle();
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        let group;
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        #[cfg(windows)]
        let mut job;
        let (force_tx, force_rx) = oneshot::channel();
        let mut child = {
            let mut s = self.0.lock().unwrap();
            if s.status == Some("stopping") {
                return Ok(());
            }
            #[cfg(unix)]
            let child = {
                let (child, owned) = spawn_guarded(cmd).map_err(|e| {
                    if e.raw_os_error() == Some(libc::ECANCELED) {
                        "无法建立项目进程守护"
                    } else {
                        "无法创建子进程，请检查 JDK、Maven 和工作目录"
                    }
                })?;
                group = owned;
                child
            };
            #[cfg(windows)]
            let child = cmd
                .spawn()
                .map_err(|_| "无法创建子进程，请检查 JDK、Maven 和工作目录")?;
            #[cfg(windows)]
            {
                job = Some(super::windows_job::attach(&child).map_err(|_| {
                    if let Some(pid) = child.id() {
                        terminate_tree(pid);
                    }
                    "无法建立项目进程守护"
                })?);
            }
            s.force = Some(force_tx);
            s.pid = child.id();
            if !build {
                s.operation = None;
                s.spawned_at = Some(Instant::now());
                s.spring_boot = s.classpath.as_ref().is_some_and(|cp| {
                    env::split_paths(cp).any(|path| {
                        path.file_name()
                            .and_then(|name| name.to_str())
                            .and_then(|name| name.strip_prefix("spring-boot-"))
                            .is_some_and(|tail| {
                                tail.ends_with(".jar")
                                    && tail.starts_with(|c: char| c.is_ascii_digit())
                            })
                    })
                });
            }
            s.status = Some(if build { "compiling" } else { "running" });
            s.code = None;
            child
        };
        let group_id = child.id().ok_or("子进程不可用")?;
        #[cfg(windows)]
        let group = OwnedChild::register(group_id);
        let accepting = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let deliver = |stream| {
            let run = self.clone();
            let active = accepting.clone();
            move |batch: Vec<LogText>| {
                // Release the state lock between disk writes so stop and status
                // need not wait for a whole batch, even on a slow filesystem.
                for line in batch {
                    let mut live = run.0.lock().unwrap();
                    if !active.load(Ordering::Acquire) {
                        break;
                    }
                    live.push_log(stream, line);
                }
            }
        };
        let mut drains = tokio::task::JoinSet::new();
        drains.spawn_on(
            drain_batches(
                child.stdout.take().unwrap(),
                encoding,
                mask.clone(),
                deliver("out"),
            ),
            logs,
        );
        drains.spawn_on(
            drain_batches(child.stderr.take().unwrap(), encoding, mask, deliver("err")),
            logs,
        );
        let result = tokio::select! {
            res=child.wait()=>res,
            _=stop=>{
                let cancelling = self.0.lock().unwrap().cancelling.is_some();
                if build || cancelling {
                    self.log(if build { "正在取消 Maven 任务…" } else { "正在取消启动…" });
                    // Closing our kill-on-close job terminates the wrapper and its JVM.
                    #[cfg(windows)]
                    drop(job.take());
                    #[cfg(unix)]
                    terminate_tree(group_id);
                    let _ = child.start_kill();
                    child.wait().await
                } else {
                    self.log("正在停止进程…");
                    #[cfg(unix)]
                    unsafe { libc::kill(-(group_id as i32),libc::SIGTERM); }
                    #[cfg(windows)]
                    if let Some(root) = env::var_os("SystemRoot") {
                        let request = Command::new(PathBuf::from(root).join("System32/taskkill.exe"))
                            .args(["/PID", &group_id.to_string(), "/T"])
                            .creation_flags(0x08000000).kill_on_drop(true).output();
                        let _ = tokio::time::timeout(Duration::from_secs(3), request).await;
                    }
                    tokio::select! {
                        res = child.wait() => res,
                        Ok(()) = force_rx => {
                            self.log("已请求强制停止");
                            #[cfg(windows)]
                            drop(job.take());
                            #[cfg(unix)]
                            terminate_tree(group_id);
                            let _ = child.start_kill();
                            child.wait().await
                        }
                    }
                }
            }
        };
        drop(group);
        #[cfg(windows)]
        drop(job);
        // The child has already exited. A detached descendant can keep an
        // inherited pipe open, so bound only the final drain, never JVM exit.
        if tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(result) = drains.join_next().await {
                if result.is_err() {
                    self.log("日志处理任务异常结束");
                }
            }
        })
        .await
        .is_err()
        {
            accepting.store(false, Ordering::Release);
            drains.abort_all();
            self.log("进程已退出，日志管道未关闭，已停止读取");
        }
        let status = result.map_err(|_| "进程状态读取失败")?;
        let mut s = self.0.lock().unwrap();
        s.force = None;
        s.pid = None;
        s.code = status.code();
        if s.status == Some("stopping") {
            return Err("已停止");
        }
        if status.success() {
            Ok(())
        } else if build {
            Err("Maven 执行失败，请检查上方日志")
        } else {
            Err("Java 进程异常退出，请检查上方日志")
        }
    }
}

fn exe(name: &str) -> String {
    format!("{name}{}", env::consts::EXE_SUFFIX)
}

// Explicit fields override imported Spring switches without duplicating them.
fn program_args(args: &[String], port: Option<u16>, profile: &str) -> Vec<String> {
    let mut result = Vec::new();
    for arg in args {
        let key = arg.split_once('=').map_or(arg.as_str(), |(k, _)| k);
        if (port.is_some() && key == "--server.port")
            || (!profile.is_empty() && key == "--spring.profiles.active")
        {
            continue;
        }
        result.push(arg.clone());
    }
    if let Some(port) = port {
        result.push(format!("--server.port={port}"));
    }
    if !profile.is_empty() {
        result.push(format!("--spring.profiles.active={profile}"));
    }
    result
}

pub(super) fn command(program: &Path, jdk: &Path, mvn: Option<&Path>) -> Command {
    let mut cmd = Command::new(program);
    cmd.env_clear();
    for key in [
        "HOME",
        "USERPROFILE",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "TEMP",
        "TMP",
        "SystemRoot",
        "WINDIR",
        "PATHEXT",
        "APPDATA",
        "LOCALAPPDATA",
    ] {
        if let Some(v) = env::var_os(key) {
            cmd.env(key, v);
        }
    }
    let path = env::var_os("PATH").unwrap_or_default();
    let mvn_bin = mvn.and_then(Path::parent);
    if let Some(home) = mvn_bin
        .filter(|bin| bin.ends_with("bin"))
        .and_then(Path::parent)
        .filter(|p| p.join("lib").is_dir() && p.join("boot").is_dir())
    {
        cmd.env("MAVEN_HOME", home).env("M2_HOME", home);
    }
    let dirs = std::iter::once(jdk.join("bin"))
        .chain(mvn_bin.map(Path::to_owned))
        .chain(env::split_paths(&path).filter(|p| p.is_absolute()));
    cmd.env("JAVA_HOME", jdk)
        .env("PATH", env::join_paths(dirs).unwrap_or(path));
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "requires JAVA_HOME and RUNNER_MVN with locally cached Maven plugins"]
    async fn maven_recompile_then_start_from_cache() {
        use super::super::Key;
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("src/main/java/demo")).unwrap();
        fs::write(
            root.join("src/main/java/demo/Main.java"),
            r#"package demo;
            public class Main { public static void main(String[] args) throws Exception {
                System.out.write(new byte[]{(byte)0xd6,(byte)0xd0,(byte)0xce,(byte)0xc4,10});
                System.out.flush();
            }}"#,
        )
        .unwrap();
        fs::write(
            root.join("pom.xml"),
            r#"<project><modelVersion>4.0.0</modelVersion>
            <groupId>demo</groupId><artifactId>app</artifactId><version>1</version>
            <properties><maven.compiler.source>8</maven.compiler.source>
            <maven.compiler.target>8</maven.compiler.target></properties></project>"#,
        )
        .unwrap();
        fs::create_dir(root.join("target")).unwrap();
        let stale = root.join("target/stale");
        fs::write(&stale, "old").unwrap();
        let project: Snapshot = serde_json::from_value(json!({
            "root":root,"id":"demo","revision":"v1","config":{
                "name":"demo","module":".","main_class":"demo.Main","jdk":"",
                "settings":env::var("RUNNER_SETTINGS").unwrap_or_default(),
                "profile":"","work_dir":root,"build_env":{"MAVEN_ARGS":"-o"},"run_env":{},
                "run_log_encoding":"gbk","missing":[],"vm_options":[],"args":[]
            }
        }))
        .unwrap();
        let cache = Cache::new(
            &root.join("state"),
            &project,
            &Key::new([42; 32]),
            env::var_os("JAVA_HOME").unwrap().into(),
            Some(env::var_os("RUNNER_MVN").unwrap().into()),
        );
        let project = Arc::new(project);
        for action in ["recompile", "start"] {
            let run = Run::default();
            let cached = cache.lookup(&project);
            let goal = Goal::select(action, cached.is_ok());
            assert_eq!(
                goal == Goal::Cached,
                action == "start",
                "{:?}",
                cached.as_ref().err()
            );
            run.begin(project.clone(), action, false, cache.clone(), cached, None)
                .unwrap();
            tokio::time::timeout(Duration::from_secs(60), async {
                while run.active() {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }
            })
            .await
            .unwrap();
            let lines = run.lines(0);
            assert_eq!(run.0.lock().unwrap().status, Some("stopped"), "{lines:?}");
            assert!(!stale.exists());
            if action == "start" {
                assert!(lines.iter().any(|l| l["text"] == "中文"), "{lines:?}");
            }
        }
    }

    #[test]
    fn cancelling_start_is_distinct_from_graceful_stop() {
        let run = Run::default();
        let _rx = run.0.lock().unwrap().prepare(false);
        run.stop().unwrap();
        assert_eq!(run.0.lock().unwrap().cancelling, Some("start"));
        run.0.lock().unwrap().status = Some("running");
        run.stop().unwrap();
        assert_eq!(run.0.lock().unwrap().cancelling, None);
    }

    #[tokio::test]
    async fn desktop_exit_tracks_launches_through_restart_and_cleanup() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let project: Arc<Snapshot> = Arc::new(
            serde_json::from_value(json!({
                "root":root,"id":"demo","config":{
                    "name":"demo","module":".","main_class":"demo.Main","jdk":"",
                    "settings":"","profile":"","work_dir":root,"build_env":{},"run_env":{},
                    "missing":[],"vm_options":[],"args":[]
                }
            }))
            .unwrap(),
        );
        let cache = Cache::new(
            &root.join("state"),
            &project,
            &super::super::Key::new([42; 32]),
            root.clone(),
            None,
        );
        let begin = |run: &Run, action, desktop, cached| {
            run.begin(
                project.clone(),
                action,
                desktop,
                cache.clone(),
                cached,
                None,
            )
            .unwrap();
        };
        // The current-thread runtime cannot poll the launches until we yield.
        // No Java or Maven installation is needed: both launches will fail.
        let standalone = Run::default();
        let manual = Run::default();
        begin(&standalone, "start", false, Ok("cp".into()));
        begin(&manual, "compile", true, Err("manual"));
        assert!(!has_desktop_project_runs());

        let normal = Run::default();
        let debug = Run::default();
        begin(&normal, "start", true, Ok("cp".into()));
        assert!(has_desktop_project_runs());
        begin(&debug, "startDebug", true, Err("missing cache"));
        normal.0.lock().unwrap().status = Some("running");
        begin(&normal, "restart", true, Ok("cp".into()));
        assert_eq!(DESKTOP_LAUNCHES.load(Ordering::Relaxed), 2);
        debug.stop().unwrap();
        assert!(has_desktop_project_runs());
        let runs = [standalone, manual, normal, debug];
        tokio::time::timeout(Duration::from_secs(3), async {
            while runs.iter().any(Run::active) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(!has_desktop_project_runs());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn cancel_build_terminates_windows_process_tree_without_force() {
        let run = Run::default();
        let mut rx = run.0.lock().unwrap().prepare(true);
        let task = run.clone();
        let join = tokio::spawn(async move {
            let mut cmd = Command::new("cmd.exe");
            cmd.args(["/D", "/C", "ping.exe -n 30 127.0.0.1"]);
            task.child(
                cmd,
                true,
                Default::default(),
                &mut rx,
                Arc::new(Redactor::default()),
            )
            .await
        });
        for _ in 0..100 {
            if !run.lines(0).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!run.lines(0).is_empty());
        run.stop().unwrap();
        assert_eq!(run.0.lock().unwrap().cancelling, Some("compile"));
        let result = tokio::time::timeout(Duration::from_secs(4), join)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, Err("已停止"));
    }

    #[test]
    fn active_tools_block_only_their_own_installation() {
        let run = Run::default();
        let jdk = Path::new("tools").join("jdk-17");
        let maven = Path::new("tools").join("maven");
        run.0.lock().unwrap().tools =
            Some((jdk.join("Contents/Home"), Some(maven.join("bin/mvn"))));
        assert!(run.uses_tool(&jdk));
        assert!(run.uses_tool(&maven));
        assert!(!run.uses_tool(Path::new("tools/jdk-1")));
        run.0.lock().unwrap().tools = None;
        assert!(!run.uses_tool(&jdk));
        assert!(!run.uses_tool(&maven));
    }

    #[tokio::test]
    async fn shared_compile_cancellation_keeps_the_other_launch_alive() {
        let worker = Run::default();
        let mut killed = worker.0.lock().unwrap().prepare(true);
        let (tx, result) = watch::channel(None);
        let job = SharedBuild {
            worker,
            inputs: [0; 32],
            waiters: AtomicUsize::new(2),
            result,
        };
        let first = Run::default();
        let second = Run::default();
        let mut a = first.0.lock().unwrap().prepare(true);
        let mut b = second.0.lock().unwrap().prepare(true);
        first.stop().unwrap();
        assert_eq!(job.wait(&first, &mut a).await, Err("已停止"));
        assert_eq!(killed.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        job.worker.log("compiled");
        tx.send(Some(Ok("cp".into()))).unwrap();
        job.wait(&second, &mut b).await.unwrap();
        assert_eq!(second.0.lock().unwrap().classpath.as_deref(), Some("cp"));
        assert_eq!(second.lines(0)[0]["text"], "compiled");
        assert!(first.0.lock().unwrap().classpath.is_none());
    }

    #[tokio::test]
    async fn last_waiter_stops_worker_and_waits_for_exit() {
        let worker = Run::default();
        let killed = worker.0.lock().unwrap().prepare(true);
        let (tx, result) = watch::channel(None);
        let job = SharedBuild {
            worker,
            inputs: [0; 32],
            waiters: AtomicUsize::new(1),
            result,
        };
        let run = Run::default();
        let mut cancel = run.0.lock().unwrap().prepare(true);
        run.stop().unwrap();
        let mut waiting = Box::pin(job.wait(&run, &mut cancel));
        tokio::select! {
            _ = &mut waiting => panic!("returned before Maven exited"),
            signal = killed => signal.unwrap(),
            _ = tokio::time::sleep(Duration::from_secs(2)) => panic!("missing cancellation"),
        }
        tx.send(Some(Err("已停止"))).unwrap();
        assert_eq!(waiting.await, Err("已停止"));
    }

    #[tokio::test]
    async fn editing_during_launch_preserves_both_instances_and_restart_uses_latest() {
        use super::super::{Input, Key, Manager};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::write(
            root.join("pom.xml"),
            "<project><artifactId>demo</artifactId></project>",
        )
        .unwrap();
        let manager = Manager {
            desktop: true,
            key: Key::new([3; 32]),
            file: root.join("run.enc"),
            projects: tokio::sync::Mutex::new(None),
        };
        manager.execute("list", Input::default()).await.unwrap();
        manager
            .projects
            .lock()
            .await
            .as_mut()
            .unwrap()
            .roots
            .insert(root.clone());
        let mut body = json!({"root":root,"port":8091,"debugPort":8092,"config":{"name":"one","module":".","mainClass":"sample.Main","jdk":"","settings":"","workDir":"","profile":"","springProfile":"dev","buildEnv":{},"runEnv":{}}});
        let input = |data: &Value| serde_json::from_value(data.clone()).unwrap();
        let saved = manager.execute("saveConfig", input(&body)).await.unwrap();
        let id = saved["id"].as_str().unwrap();
        let (normal, debug) = {
            let guard = manager.projects.lock().await;
            let e = &guard.as_ref().unwrap().entries[id];
            for (run, is_debug) in [(&e.run, false), (&e.debug_run, true)] {
                let mut state = run.0.lock().unwrap();
                state.active_snapshot = Some(e.launch_snapshot(is_debug));
                state.status = Some(if is_debug { "running" } else { "compiling" });
                state.debug = is_debug;
                state.push("system", "before".into());
            }
            (e.run.clone(), e.debug_run.clone())
        };
        body["id"] = saved["id"].clone();
        body["revision"] = saved["revision"].clone();
        body["port"] = json!(8100);
        let updated = manager.execute("saveConfig", input(&body)).await.unwrap();
        assert_eq!(updated["logRevision"], saved["logRevision"]);
        assert_eq!(updated["normalRun"]["activePort"], 8091);
        assert_eq!(updated["normalRun"]["launchRequested"], true);
        assert_eq!(updated["normalRun"]["configChanged"], true);
        assert_eq!(updated["debugRun"]["configChanged"], false);
        assert!(manager.execute("saveConfig", input(&body)).await.is_err());
        assert!(manager
            .execute("remove", input(&json!({"id":id})))
            .await
            .is_err());
        let guard = manager.projects.lock().await;
        let e = &guard.as_ref().unwrap().entries[id];
        assert!(Arc::ptr_eq(&normal.0, &e.run.0) && Arc::ptr_eq(&debug.0, &e.debug_run.0));
        assert_eq!(e.run.lines(0).len(), 1);
        assert_eq!(e.debug_run.lines(0).len(), 1);
        normal.0.lock().unwrap().status = Some("running");
        let cache = Cache::new(&manager.file, &e.snapshot, &manager.key, root.clone(), None);
        normal
            .begin(
                e.launch_snapshot(false),
                "restart",
                true,
                cache,
                Ok("cp".into()),
                None,
            )
            .unwrap();
        normal.0.lock().unwrap().ready = true;
        let mut description = json!({});
        normal.describe(&mut description, &e.snapshot);
        assert_eq!(description["status"], "stopping");
        assert_eq!(description["ready"], false);
        let state = normal.0.lock().unwrap();
        assert_eq!(state.restart.as_ref().unwrap().0.port, Some(8100));
        assert_eq!(state.active_snapshot.as_ref().unwrap().port, Some(8091));
        assert_eq!(debug.active_snapshot().unwrap().port, Some(8092));
    }

    #[test]
    fn startup_window_ends_on_ready_stop_or_timeout() {
        let mut s = Live::default();
        let _rx = s.prepare(false);
        assert!(s.launching());
        s.status = Some("running");
        s.spawned_at = Some(Instant::now() - Duration::from_secs(2));
        assert!(!s.launching());
        s.push("out", ":: Spring Boot ::".into());
        assert!(s.launching());
        s.push("out", "Started Demo in 2.5 seconds".into());
        assert!(s.ready && !s.launching());
        s.ready = false;
        s.status = Some("stopping");
        assert!(!s.launching());
        s.status = Some("running");
        s.spawned_at = Some(Instant::now() - Duration::from_secs(121));
        assert!(!s.launching() && !s.ready);
    }

    #[tokio::test]
    async fn cancelled_queue_does_not_consume_build_capacity() {
        let slots = tokio::sync::Semaphore::new(1);
        let first = slots.acquire().await.unwrap();
        let (tx, mut rx) = oneshot::channel();
        let mut pending = Box::pin(build_slot(&slots, &mut rx));
        assert!(futures_util::poll!(&mut pending).is_pending());
        tx.send(()).unwrap();
        assert_eq!(pending.await.unwrap_err(), "已停止");
        drop(first);
        assert_eq!(slots.available_permits(), 1);
    }

    #[test]
    fn live_log_search_tracks_new_lines_eviction_and_generation() {
        let run = Run::default();
        let page = |after, query: &str| {
            let input = crate::project_runner::Input {
                after,
                query: query.into(),
                ..Default::default()
            };
            run.page(Path::new("."), false, &input).unwrap()
        };
        {
            let mut live = run.0.lock().unwrap();
            live.reset_log("first".into(), true);
            live.push("out", "HIT".into());
            live.push("out", "skip".into());
        }
        assert_eq!(page(None, "hit")["lines"][0]["seq"], 1);
        let idle = page(Some(2), "hit");
        assert_eq!(idle["lines"], json!([]));
        assert_eq!(idle["hasOlder"], true);
        run.log("hit");
        assert_eq!(page(Some(2), "hit")["lines"][0]["seq"], 3);
        assert_eq!(page(Some(3), "miss")["hasOlder"], false);
        assert_eq!(page(Some(3), "hit")["hasOlder"], true);
        {
            let mut live = run.0.lock().unwrap();
            for _ in 0..3000 {
                live.push("out", "other".into());
            }
        }
        assert_eq!(page(Some(3003), "hit")["hasOlder"], false);
        run.0.lock().unwrap().reset_log("second".into(), true);
        run.log("hit");
        assert_eq!(page(None, "hit")["lines"][0]["seq"], 1);
    }

    #[test]
    fn live_logs_are_bounded_by_bytes() {
        let run = Run::default();
        let mut live = run.0.lock().unwrap();
        for _ in 0..20 {
            live.push("out", "x".repeat(1024 * 1024));
        }
        assert_eq!(live.buffer.len(), 16);
        assert_eq!(live.bytes, LOG_BYTES);
        assert_eq!(live.buffer.front().unwrap().0, 5);
    }

    #[test]
    fn bounded_output_and_ready_status() {
        assert_eq!(
            crate::project_runner::environment::major("corretto-1.8"),
            Some(8)
        );
        assert_eq!(
            crate::project_runner::environment::major("17.0.1"),
            Some(17)
        );
        let run = Run::default();
        let mut live = run.0.lock().unwrap();
        live.status = Some("running");
        for _ in 0..3500 {
            live.push("out", "x".repeat(1024));
        }
        live.push("out", "Started Demo in 1.5 seconds".into());
        assert!(live.ready);
        assert_eq!(live.buffer.len(), 3000);
        drop(live);
        let latest = run.lines(3500);
        assert_eq!(latest.len(), 1);
        assert_eq!(latest[0]["seq"], 3501);
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn guarded_groups_are_isolated() {
        use std::os::unix::process::ExitStatusExt;
        let launch = || {
            let mut cmd = Command::new("/bin/sleep");
            cmd.arg("20").kill_on_drop(true);
            spawn_guarded(cmd).unwrap()
        };
        let (child, first) = launch();
        let (mut survivor, second) = launch();
        assert_eq!(unsafe { libc::getpgid(first.pid as i32) }, first.pid as i32);
        drop(first);
        let wait = |mut p: tokio::process::Child| async move {
            let status = tokio::time::timeout(Duration::from_secs(4), p.wait())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(status.signal(), Some(libc::SIGKILL));
        };
        wait(child).await;
        assert!(survivor.try_wait().unwrap().is_none());
        drop(second);
        wait(survivor).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn guardian_cleans_workloads_after_owner_death() {
        use tokio::io::{AsyncBufReadExt, BufReader};

        const OWNER: &str = "NODE_TOOLS_TEST_GUARDED_OWNER";
        if env::var_os(OWNER).is_some() {
            let launch = || {
                let mut cmd = Command::new("/bin/sh");
                cmd.args(["-c", "echo workload-ready; exec /bin/sleep 20"]);
                spawn_guarded(cmd).unwrap()
            };
            let _first = launch();
            let _second = launch();
            tokio::time::sleep(Duration::from_secs(20)).await;
            return;
        }

        let mut owner = Command::new(env::current_exe().unwrap())
            .args(["guardian_cleans_workloads_after_owner_death", "--nocapture"])
            .env(OWNER, "1")
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        // The owner and both workloads hold stdout. EOF requires all three
        // writers to close, even on hosts that reap orphaned zombies slowly.
        let mut lines = BufReader::new(owner.stdout.take().unwrap()).lines();
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut ready = 0;
            while ready < 2 {
                let line = lines.next_line().await.unwrap().unwrap();
                ready += line.matches("workload-ready").count();
            }
        })
        .await
        .unwrap();
        owner.kill().await.unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            while lines.next_line().await.unwrap().is_some() {}
        })
        .await
        .unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn guarded_spawn_preserves_command_and_exec_errors() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        let mut bad_directory = Command::new("/bin/sh");
        bad_directory.current_dir(&missing);
        for cmd in [bad_directory, Command::new(&missing)] {
            let err = spawn_guarded(cmd).err().unwrap();
            assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
        }
        let mut cmd = Command::new("sh");
        cmd.current_dir(dir.path())
            .env_clear()
            .env("PATH", "/bin")
            .env("EXPECTED", dir.path())
            .args([
                "-c",
                r#"[ . -ef "$EXPECTED" ] && [ "$1" = 'a b; $HOME' ]"#,
                "test",
                "a b; $HOME",
            ]);
        let (mut child, _group) = spawn_guarded(cmd).unwrap();
        assert!(child.wait().await.unwrap().success());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn force_requires_a_pending_stop_and_is_single_use() {
        let run = Run::default();
        let mut rx = run.0.lock().unwrap().prepare(false);
        let task = run.clone();
        let join = tokio::spawn(async move {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", "trap '' TERM; echo ready; exec /bin/sleep 30"]);
            task.child(
                cmd,
                false,
                Default::default(),
                &mut rx,
                Arc::new(Redactor::default()),
            )
            .await
        });
        for _ in 0..100 {
            if !run.lines(0).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(run.force_stop().is_err());
        run.stop().unwrap();
        assert!(run.stop().is_err());
        run.force_stop().unwrap();
        assert!(run.force_stop().is_err());
        assert!(tokio::time::timeout(Duration::from_secs(3), join)
            .await
            .unwrap()
            .unwrap()
            .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_cleans_child_group_and_drains_logs() {
        let run = Run::default();
        let mut rx = run.0.lock().unwrap().prepare(false);
        let task = run.clone();
        let join = tokio::spawn(async move {
            let mut cmd = Command::new("/bin/sh");
            cmd.args([
                "-c",
                r#"trap 'exit' TERM; (trap '' TERM; exec /bin/sleep 20) & echo $!; wait"#,
            ]);
            task.child(
                cmd,
                false,
                Default::default(),
                &mut rx,
                Arc::new(Redactor::default()),
            )
            .await
        });
        for _ in 0..100 {
            if !run.lines(0).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let pid: i32 = run.lines(0)[0]["text"].as_str().unwrap().parse().unwrap();
        run.stop().unwrap();
        assert!(tokio::time::timeout(Duration::from_secs(5), join)
            .await
            .unwrap()
            .unwrap()
            .is_err());
        for _ in 0..100 {
            if unsafe { libc::kill(pid, 0) } != 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("descendant survived stop");
    }
}

#[test]
fn explicit_spring_options_replace_imported_switches() {
    let options = vec![
        "--server.port=1".to_string(),
        "--spring.profiles.active=test".to_string(),
        "--other=2".to_string(),
    ];
    assert_eq!(program_args(&options, None, ""), options);
    assert_eq!(
        program_args(&options, Some(8091), "dev"),
        [
            "--other=2",
            "--server.port=8091",
            "--spring.profiles.active=dev"
        ]
    );
}
