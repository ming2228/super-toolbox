// A loop owns its queues. No JS values or runtimes ever cross a thread.
// Threads exit when the last request releases the plan, even on VM reset.
use super::{AsyncRuntime, Duration, Files, Instant, Value};
use futures_util::{stream::FuturesUnordered, StreamExt};
use std::{
    cell::RefCell,
    rc::Rc,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tokio::sync::{mpsc, oneshot};

pub(crate) struct Scripts {
    cache: super::cache::Shared,
    lanes: Vec<Mutex<Option<mpsc::UnboundedSender<Job>>>>,
    cursor: AtomicUsize,
}
struct Job {
    cache: super::cache::Shared,
    input: Value,
    files: Files,
    client: reqwest::Client,
    cancel: oneshot::Receiver<()>,
    done: oneshot::Sender<Result<Value, String>>,
}
type Idle = Rc<RefCell<Option<(Instant, AsyncRuntime)>>>;
const IDLE: Duration = Duration::from_secs(15);
fn slots() -> usize {
    static COUNT: OnceLock<usize> = OnceLock::new();
    *COUNT.get_or_init(|| {
        let cores = std::thread::available_parallelism().map_or(1, usize::from);
        std::env::var("SUPER_TOOLBOX_HTTP_SCRIPT_SLOTS")
            .ok()
            .and_then(|s| s.parse().ok())
            .filter(|n| (1..=cores).contains(n))
            .unwrap_or((cores / 2).clamp(1, 4))
    })
}
impl Scripts {
    pub(crate) fn new(concurrency: usize) -> Arc<Self> {
        Arc::new(Self {
            cache: Default::default(),
            lanes: (0..slots().min(concurrency.max(1)))
                .map(|_| Mutex::new(None))
                .collect(),
            cursor: AtomicUsize::new(0),
        })
    }
    pub(super) async fn run(
        &self,
        input: Value,
        files: Files,
        client: reqwest::Client,
        cancel: oneshot::Receiver<()>,
    ) -> Result<Value, String> {
        let (done, reply) = oneshot::channel();
        let i = self.cursor.fetch_add(1, Ordering::Relaxed) % self.lanes.len();
        {
            let mut lane = self.lanes[i].lock().map_err(|_| "脚本执行线程异常")?;
            if lane.as_ref().is_none_or(|tx| tx.is_closed()) {
                let (tx, rx) = mpsc::unbounded_channel();
                let handle = tokio::runtime::Handle::current();
                std::thread::Builder::new()
                    .name("http-script".into())
                    .stack_size(4 * 1024 * 1024)
                    .spawn(move || handle.block_on(worker(rx)))
                    .map_err(|e| e.to_string())?;
                *lane = Some(tx);
            }
            // The scheduler has already admitted at most one job per HTTP slot.
            lane.as_ref()
                .unwrap()
                .send(Job {
                    cache: self.cache.clone(),
                    input,
                    files,
                    client,
                    cancel,
                    done,
                })
                .map_err(|_| "脚本执行线程已退出")?;
        }
        reply.await.map_err(|_| "脚本执行中断")?
    }
}
async fn worker(mut rx: mpsc::UnboundedReceiver<Job>) {
    let idle: Idle = Rc::new(RefCell::new(None));
    let mut active = FuturesUnordered::new();
    let busy = Rc::new(std::cell::Cell::new(Duration::ZERO));
    loop {
        let expiry = idle
            .borrow()
            .as_ref()
            .map(|(t, _)| IDLE.saturating_sub(t.elapsed()));
        if expiry == Some(Duration::ZERO) {
            idle.borrow_mut().take();
            continue;
        }
        tokio::select! {
            job=rx.recv()=>match job {
                Some(job)=>active.push(scheduled(job,idle.clone(),busy.clone())),
                None=>break
            },
            _=active.next(),if !active.is_empty()=>{},
            _=tokio::time::sleep(expiry.unwrap_or(IDLE)),if expiry.is_some()=>{idle.borrow_mut().take();}
        }
    }
}

// Share CPU slots across accounts without sharing any runtime or cache.
// Polling may run JS, but waiting for a socket never holds a permit.
async fn scheduled(job: Job, idle: Idle, busy: Rc<std::cell::Cell<Duration>>) {
    use std::{
        future::{poll_fn, Future},
        task::ready,
    };
    use tokio::sync::Semaphore;
    static CPU: OnceLock<Arc<Semaphore>> = OnceLock::new();
    let mut gate = tokio_util::sync::PollSemaphore::new(
        CPU.get_or_init(|| Arc::new(Semaphore::new(slots())))
            .clone(),
    );
    // Synchronous work done by another request on this lane does not
    // consume a suspended script's execution budget. Network time still counts.
    let paused = Rc::new(std::cell::Cell::new(Duration::ZERO));
    let mut previous = busy.get();
    let work = execute(job, idle, paused.clone());
    tokio::pin!(work);
    poll_fn(|cx| {
        let _permit = ready!(gate.poll_acquire(cx)).expect("process-wide script gate stays open");
        paused.set(paused.get() + busy.get().saturating_sub(previous));
        let start = Instant::now();
        let result = work.as_mut().poll(cx);
        previous = busy.get() + start.elapsed();
        busy.set(previous);
        result
    })
    .await
}

async fn execute(job: Job, idle: Idle, paused: Rc<std::cell::Cell<Duration>>) {
    let Job {
        cache,
        input,
        files,
        client,
        mut cancel,
        done,
    } = job;
    if cancel.try_recv() != Err(oneshot::error::TryRecvError::Empty) {
        return;
    }
    let mut stats = super::perf::Stats::new();
    stats.paused = paused;
    let rt = idle.borrow_mut().take().map(|(_, rt)| rt);
    let result = async {
        let start = stats.timer();
        let raw = input.to_string();
        stats.bridge = super::perf::elapsed(start);
        drop(input);
        let rt = match rt {
            Some(rt) => {
                stats.reused = true;
                rt
            }
            None => {
                let start = stats.timer();
                let rt = super::runtime().await?;
                stats.init = super::perf::elapsed(start);
                rt
            }
        };
        let result = super::in_context(
            &rt,
            raw,
            files,
            client,
            cancel,
            false,
            Some(cache),
            &mut stats,
        )
        .await;
        rt.set_interrupt_handler(None).await;
        if result.is_ok()
            && !stats.trace.fault.get()
            && !rt.is_job_pending().await
            && idle.borrow().is_none()
        {
            let start = stats.timer();
            rt.run_gc().await;
            stats.gc = super::perf::elapsed(start);
            stats.heap = rt.memory_usage().await.malloc_size;
            if stats.heap < 2 * 1024 * 1024 && !rt.is_job_pending().await {
                idle.borrow_mut().replace((Instant::now(), rt));
            }
        }
        result
    }
    .await;
    stats.finish(result.is_ok());
    let _ = done.send(result);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[tokio::test]
    async fn reuse_requires_a_clean_context() {
        let idle: Idle = Default::default();
        let cache: super::super::cache::Shared = Default::default();
        for i in 0..6 {
            let code=match i{
                2=>"throw Error('discard this runtime')",
                3=>"setTimeout(()=>{globalThis.dirty=1},30000)",
                4=>"console.log('edited')",
                _=>"if(globalThis.dirty || Object.prototype.dirty)throw Error('leak');globalThis.dirty=1;Object.prototype.dirty=1;console.log('clean');"
            };
            let input = json!({"input":{"preScript":code},"data":{"vars":{},"setupOnly":true,"runtimeVars":{},"jsonKeys":[]}});
            let (_guard, cancel) = oneshot::channel();
            let (done, reply) = oneshot::channel();
            execute(
                Job {
                    input,
                    cache: cache.clone(),
                    files: Files::new(),
                    client: reqwest::Client::new(),
                    cancel,
                    done,
                },
                idle.clone(),
                Default::default(),
            )
            .await;
            let result = reply.await.unwrap();
            if i == 2 {
                assert!(result.unwrap_err().contains("discard"));
            } else if i != 3 {
                assert_eq!(
                    result.unwrap()["result"]["logs"][0],
                    if i == 4 { "edited" } else { "clean" }
                );
            }
            assert_eq!(idle.borrow().is_some(), !matches!(i, 2 | 3), "round {i}");
        }
    }
}

#[cfg(test)]
mod timing_tests {
    use super::*;
    use serde_json::json;
    #[tokio::test]
    async fn waiting_on_other_scripts_does_not_spend_the_script_budget() {
        let scripts = Scripts::new(1);
        let run = || async {
            let input = json!({"input":{"preScript":"
              await new Promise(r => setTimeout(r, 100));
              const end=Date.now()+1150;
              while (Date.now()<end) {}
              console.log('ok');
            "},"data":{"vars":{},"setupOnly":true,"runtimeVars":{},"jsonKeys":[]}});
            let (_guard, cancel) = oneshot::channel();
            let result = scripts
                .run(input, Files::new(), reqwest::Client::new(), cancel)
                .await
                .unwrap();
            assert_eq!(result["result"]["logs"][0], "ok");
        };
        tokio::join!(run(), run(), run());
    }
}
