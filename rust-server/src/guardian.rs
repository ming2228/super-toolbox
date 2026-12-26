//! One helper per host process. Only the host owns the write end of the pipe.
//! Registration is acknowledged before work may start. EOF does not require a
//! functioning host runtime, window, web socket, database pool or shutdown hook.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{self, BufRead, Read, Write},
    process::{Child, Command, Stdio},
    sync::{mpsc, OnceLock},
    time::Duration,
};
use uuid::Uuid;

const MODE: &str = "--toolbox-task-guardian";
const MAX_FRAME: usize = 8 * 1024 * 1024;
const IDLE: Duration = Duration::from_secs(15);
const READY: &[u8] = b"nt-guardian-v1\n";

#[derive(Serialize, Deserialize)]
enum Task {
    Mysql(Value),
    Remote(Value),
    #[cfg(unix)]
    Group(u32),
}
type Tasks = HashMap<String, Task>;
enum Request {
    Add(String, Task, mpsc::Sender<io::Result<()>>),
    Remove(String),
    Shutdown,
}
static BROKER: OnceLock<io::Result<mpsc::Sender<Request>>> = OnceLock::new();

fn broker() -> io::Result<&'static mpsc::Sender<Request>> {
    BROKER
        .get_or_init(|| {
            let (tx, rx) = mpsc::channel();
            std::thread::Builder::new()
                .name("task-registry".into())
                .spawn(move || manage(rx))?;
            Ok(tx)
        })
        .as_ref()
        .map_err(|e| io::Error::from(e.kind()))
}

pub(crate) struct Registration(String);
impl Registration {
    fn register(task: Task) -> io::Result<Self> {
        let handle = Self(Uuid::new_v4().simple().to_string());
        let (tx, rx) = mpsc::channel();
        broker()?
            .send(Request::Add(handle.0.clone(), task, tx))
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
        rx.recv_timeout(Duration::from_secs(4))
            .map_err(|_| io::ErrorKind::TimedOut)??;
        Ok(handle)
    }

    #[cfg(unix)]
    pub(crate) fn group(pid: u32) -> io::Result<Self> {
        Self::register(Task::Group(pid))
    }

    pub(crate) async fn mysql_async(target: Value) -> io::Result<Self> {
        tokio::task::spawn_blocking(move || Self::register(Task::Mysql(target))).await?
    }

    pub(crate) async fn remote_async(target: Value) -> io::Result<Self> {
        tokio::task::spawn_blocking(move || Self::register(Task::Remote(target))).await?
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Some(Ok(tx)) = BROKER.get() {
            let _ = tx.send(Request::Remove(std::mem::take(&mut self.0)));
        }
    }
}

// Signal EOF before runtime teardown can drop the registrations of running SQL.
pub(crate) fn shutdown() {
    if let Some(Ok(tx)) = BROKER.get() {
        let _ = tx.send(Request::Shutdown);
    }
}

struct Helper(Child);

impl Helper {
    fn start(tasks: &Tasks) -> io::Result<Self> {
        let mut cmd = Command::new(std::env::current_exe()?);
        #[cfg(not(test))]
        cmd.arg(MODE);
        #[cfg(test)]
        cmd.args(["--exact", "guardian::tests::child_entry", "--nocapture"])
            .env("NT_GUARD_TEST", "1");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let mut child = Self(
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?,
        );
        let mut out = io::BufReader::with_capacity(1, child.0.stdout.as_mut().unwrap());
        let mut line = Vec::new();
        // Test harnesses can print a preamble. No credentials before this handshake.
        loop {
            if out.read_until(b'\n', &mut line)? == 0 || line.len() > 4096 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if line.ends_with(READY) {
                break;
            }
        }
        for (id, task) in tasks {
            child.send(id, Some(task))?;
        }
        Ok(child)
    }

    fn send(&mut self, id: &str, task: Option<&Task>) -> io::Result<()> {
        let frame = serde_json::to_vec(&(id, task))?;
        if frame.len() >= MAX_FRAME {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let input = self.0.stdin.as_mut().unwrap();
        input.write_all(&frame)?;
        input.write_all(b"\n")?;
        let mut ack = [0];
        self.0.stdout.as_mut().unwrap().read_exact(&mut ack)?;
        if ack != [1] {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(())
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        let _ = self.0.wait();
    }
}

fn manage(rx: mpsc::Receiver<Request>) {
    let mut tasks = Tasks::new();
    let mut helper: Option<Helper> = None;
    loop {
        let timeout = if tasks.is_empty() {
            IDLE
        } else {
            Duration::from_secs(1)
        };
        let msg = rx.recv_timeout(timeout);
        if helper
            .as_mut()
            .is_some_and(|h| matches!(h.0.try_wait(), Ok(Some(_))))
        {
            helper.take();
        }
        match msg {
            Ok(Request::Add(id, task, ack)) => {
                let result = (|| {
                    if helper.is_none() {
                        helper = Some(Helper::start(&tasks)?);
                    }
                    helper.as_mut().unwrap().send(&id, Some(&task))?;
                    tasks.insert(id, task);
                    Ok(())
                })();
                let _ = ack.send(result);
            }
            Ok(Request::Remove(id)) => {
                if tasks.remove(&id).is_some() {
                    if let Some(child) = helper.as_mut() {
                        let _ = child.send(&id, None);
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if tasks.is_empty() {
                    helper.take();
                } else if helper.is_none() {
                    helper = Helper::start(&tasks).ok();
                }
            }
            Ok(Request::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => return,
        }
    }
}

pub fn run_if_guardian() -> bool {
    if std::env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new(MODE)) {
        return false;
    }
    listen();
    true
}

fn listen() {
    let mut tasks = Tasks::new();
    {
        let mut input = io::stdin().lock();
        let mut output = io::stdout().lock();
        if output
            .write_all(READY)
            .and_then(|_| output.flush())
            .is_err()
        {
            return;
        }
        loop {
            let mut buf = Vec::new();
            if !matches!((&mut input).take(MAX_FRAME as u64).read_until(b'\n', &mut buf),Ok(n) if n > 0)
                || buf.last() != Some(&b'\n')
            {
                break;
            }
            let Ok((id, task)) = serde_json::from_slice::<(String, Option<Task>)>(&buf) else {
                break;
            };
            let accepted = match task {
                #[cfg(unix)]
                Some(Task::Group(pid))
                    if pid <= 1
                        || pid > i32::MAX as u32
                        || unsafe { libc::getpgid(pid as i32) } != pid as i32 =>
                {
                    false
                }
                Some(task) => {
                    tasks.insert(id, task);
                    true
                }
                None => {
                    tasks.remove(&id);
                    true
                }
            };
            if output
                .write_all(&[accepted as u8])
                .and_then(|_| output.flush())
                .is_err()
            {
                break;
            }
        }
    }
    if tasks.is_empty() {
        return;
    }
    #[cfg(unix)]
    for task in tasks.values() {
        if let Task::Group(pid) = task {
            unsafe {
                libc::kill(-(*pid as i32), libc::SIGKILL);
            }
        }
    }
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return;
    };
    rt.block_on(async {
        let mut pending = tokio::task::JoinSet::new();
        for task in tasks.into_values() {
            pending.spawn(async move {
                match task {
                    Task::Mysql(target) => crate::http::workbench::kill_orphan(target).await,
                    Task::Remote(target) => crate::service_connections::close_orphan(target).await,
                    #[cfg(unix)]
                    Task::Group(_) => {}
                }
            });
        }
        let _ = tokio::time::timeout(Duration::from_secs(12), async {
            while pending.join_next().await.is_some() {}
        })
        .await;
    });
    rt.shutdown_timeout(Duration::from_millis(250));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn child_entry() {
        if std::env::var_os("NT_GUARD_TEST").is_some() {
            listen();
        }
    }
    #[test]
    fn helper_acknowledges_each_registration() {
        let mut child = Helper::start(&Tasks::new()).unwrap();
        let id = Uuid::new_v4().to_string();
        child.send(&id, Some(&Task::Mysql(Value::Null))).unwrap();
        child.send(&id, None).unwrap();
        drop(child.0.stdin.take());
        assert!(child.0.wait().unwrap().success());
    }
}
