use super::{crypto::Crypto, Job, Queue};
use crate::http::engine::{self, Files};
use base64::{engine::general_purpose::STANDARD, Engine};
use rquickjs::{prelude::Func, Object};
use serde_json::{json, Value};
use std::{cell::RefCell, collections::HashMap, rc::Rc, sync::Arc, time::Duration};
use tokio::sync::{mpsc::WeakSender, oneshot};

pub(super) fn max_loop_concurrency() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get().saturating_sub(1).max(1))
}

// A plan belongs to one trusted VM. In-flight jobs hold immutable data only.
struct Template {
    scripts: Arc<engine::Scripts>,
    input: Value,
    large: Value,
    files: Files,
    size: usize,
}
struct Plan {
    template: Arc<Template>,
    active: u32,
    high_water: usize,
    count: u64,
    next: u64,
    interval: f64,
    ready: f64,
}
fn available(plans: &HashMap<String, Plan>, id: &str) -> bool {
    let Some(next) = plans.get(id) else {
        return true;
    };
    let used: u32 = plans
        .values()
        .map(|p| p.active * weight(p.template.size + p.high_water))
        .sum();
    used + weight(next.template.size + next.high_water) <= BUDGET
}
impl Plan {
    // Positive = 1-based iteration, negative = delay, zero = exhausted.
    fn claim(&mut self, now: f64) -> f64 {
        if self.next >= self.count {
            return 0.;
        }
        if now < self.ready {
            return now - self.ready;
        }
        self.next += 1;
        self.ready = now + self.interval;
        self.next as f64
    }
    fn parse(raw: String) -> Result<Self, String> {
        let size = raw.len();
        let mut job: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let mut files = Files::new();
        decode_files(&mut job, &mut files)?;
        Ok(Self {
            active: 0,
            high_water: 0,
            count: job["count"].as_u64().ok_or("缺少次数")?,
            next: 0,
            interval: job["interval"].as_f64().unwrap_or_default(),
            ready: 0.,
            template: Arc::new(Template {
                scripts: engine::Scripts::new(job["concurrency"].as_u64().unwrap_or(1) as usize),
                input: job["input"].take(),
                large: job["large"].take(),
                files,
                size,
            }),
        })
    }
}
fn decode_files(job: &mut Value, files: &mut Files) -> Result<(), String> {
    if let Some(uploads) = job["uploads"].take().as_array() {
        for item in uploads {
            let get = |k: &str| item[k].as_str().ok_or("上传字段缺失");
            files.insert(
                get("formItemId")?.into(),
                (
                    get("filename")?.into(),
                    get("contentType")?.into(),
                    STANDARD
                        .decode(get("bytes")?)
                        .map_err(|e| e.to_string())?
                        .into(),
                ),
            );
        }
    }
    Ok(())
}

// MiB units of estimated transient work, independent of script/response limits.
// Per workspace. Admit before claim/preparation, so waiters retain no payload.
const BUDGET: u32 = 128;
fn weight(bytes: usize) -> u32 {
    (4 + bytes.saturating_mul(4).div_ceil(1024 * 1024)).min(BUDGET as usize) as u32
}
async fn send(
    raw: String,
    plan: Option<Arc<Template>>,
    client: reqwest::Client,
    rx: oneshot::Receiver<()>,
) -> Result<Value, String> {
    let mut job: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    drop(raw);
    let mut files = Files::new();
    let scripts = plan.as_ref().map(|p| p.scripts.clone());
    if let Some(plan) = plan {
        files = plan.files.clone();
        job["input"] = plan.input.clone();
        if let Some(large) = plan.large.as_object() {
            let vars = job["data"]["runtimeVars"]
                .as_object_mut()
                .ok_or("缺少变量")?;
            for (k, v) in large {
                if !vars.contains_key(k) {
                    vars.insert(k.clone(), v.clone());
                }
            }
        }
    } else {
        decode_files(&mut job, &mut files)?;
    }
    engine::execute_job(job, scripts, files, client, rx).await
}

pub(super) struct Jobs {
    sender: WeakSender<Job>,
    client: reqwest::Client,
    running: RefCell<HashMap<String, oneshot::Sender<()>>>,
    plans: RefCell<HashMap<String, Plan>>,
}
impl Jobs {
    pub(super) fn new(sender: WeakSender<Job>) -> Self {
        Self {
            sender,
            client: reqwest::Client::new(),
            running: Default::default(),
            plans: Default::default(),
        }
    }
    pub(super) fn attach(
        self,
        host: &Object<'_>,
        keys: Rc<Crypto>,
        workspace: Option<super::Key>,
    ) -> rquickjs::Result<()> {
        let jobs = Rc::new(self);
        let owner = jobs.clone();
        host.set(
            "loopPlan",
            Func::from(move |id: String, raw: String| {
                let mut plans = owner.plans.borrow_mut();
                if raw.is_empty() {
                    plans.remove(&id);
                    if plans.is_empty() {
                        keys.unpin();
                    }
                } else {
                    let plan = match Plan::parse(raw) {
                        Ok(p) => p,
                        Err(e) => return e,
                    };
                    if let Some(key) = workspace.as_ref() {
                        keys.pin(&key.iter().map(|b| format!("{b:02x}")).collect::<String>());
                    }
                    plans.insert(id, plan);
                }
                String::new()
            }),
        )?;
        let owner = jobs.clone();
        host.set(
            "loopAvailable",
            Func::from(move |id: String| available(&owner.plans.borrow(), &id)),
        )?;
        let owner = jobs.clone();
        host.set(
            "loopActive",
            Func::from(move |id: String, active: bool| {
                if let Some(plan) = owner.plans.borrow_mut().get_mut(&id) {
                    if active {
                        plan.active += 1;
                    } else {
                        plan.active = plan.active.saturating_sub(1);
                    }
                }
            }),
        )?;
        let owner = jobs.clone();
        host.set(
            "loopClaim",
            Func::from(move |id: String, now: f64| {
                owner
                    .plans
                    .borrow_mut()
                    .get_mut(&id)
                    .map_or(f64::NAN, |plan| plan.claim(now))
            }),
        )?;
        host.set(
            "schedule",
            Func::from(
                move |id: String, raw: String, delay: i64, run: rquickjs::prelude::Opt<String>| {
                    jobs.schedule(id, raw, delay, run.0)
                },
            ),
        )
    }

    fn schedule(&self, id: String, raw: String, delay: i64, run: Option<String>) -> bool {
        let mut running = self.running.borrow_mut();
        running.retain(|_, v| !v.is_closed());
        if delay < 0 {
            running.remove(&id);
            return true;
        }
        // A cancellation or local failure can require one storage-only
        // continuation per active slot. It neither sends HTTP nor takes a
        // timer slot, even when every network slot is occupied.
        if raw.is_empty() && delay == 0 && run.is_some() {
            let Some(tx) = self.sender.upgrade() else {
                return false;
            };
            tokio::spawn(async move {
                let resume = json!({"op":"resume","id":id,"loopCompletion":true});
                if Queue(tx).submit(resume, None, None).await.is_err() {
                    eprintln!("app-store: failed to dispatch loop commit");
                }
            });
            return true;
        }
        if running.len() >= 32.max(max_loop_concurrency() + 1) {
            return false;
        }
        let plan = if let Some(run) = run {
            let mut plans = self.plans.borrow_mut();
            let Some(plan) = plans.get_mut(&run) else {
                return false;
            };
            plan.high_water = plan.high_water.max(raw.len());
            Some(plan.template.clone())
        } else {
            None
        };
        let (tx, mut rx) = oneshot::channel();
        let weak = self.sender.clone();
        let client = self.client.clone();
        running.insert(id.clone(), tx);
        tokio::spawn(async move {
            let is_loop = plan.is_some();
            let mut output = if raw.is_empty() {
                tokio::select! {_=&mut rx=>return,_=tokio::time::sleep(Duration::from_millis(delay as u64))=>Value::Null}
            } else {
                send(raw, plan, client, rx)
                    .await
                    .unwrap_or_else(|e| json!({"error":e}))
            };
            if is_loop {
                clip_body(&mut output);
            }
            if let Some(tx) = weak.upgrade() {
                let mut resume = json!({"op":"resume","id":id});
                resume["output"] = output;
                if is_loop {
                    resume["loopCompletion"] = Value::Bool(true);
                }
                if Queue(tx).submit(resume, None, None).await.is_err() {
                    // Network effects are not repeatable. Never requeue a response.
                    eprintln!("app-store: failed to dispatch background completion");
                }
            }
        });
        true
    }
}

// Only after all scripts, assertions and masking. Match the existing UTF-8
// prefix used by boundedResult. The store still allocates the remaining budget.
fn clip_body(output: &mut Value) {
    const CAP: usize = 256 * 1024;
    if let Some(Value::String(body)) = output.get_mut("result").and_then(|r| r.get_mut("body")) {
        if body.len() > CAP {
            body.truncate(body.floor_char_boundary(CAP));
            body.shrink_to_fit();
            output["bodyClipped"] = Value::Bool(true);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn count_and_spacing() {
        let mut plan = Plan::parse(r#"{"count":2,"interval":10}"#.into()).unwrap();
        assert_eq!(plan.claim(50.), 1.);
        assert_eq!(plan.claim(52.), -8.);
        assert_eq!(plan.claim(60.), 2.);
        assert_eq!(plan.claim(60.), 0.);
    }
    #[test]
    fn admission_precedes_claim_and_tracks_collection_size() {
        let mut plans = HashMap::new();
        let mut plan = Plan::parse(r#"{"count":3}"#.into()).unwrap();
        plan.high_water = 40 * 1024 * 1024;
        plan.active = 1;
        plans.insert("r".into(), plan);
        assert!(!available(&plans, "r"));
        assert_eq!(plans["r"].next, 0);
        plans.get_mut("r").unwrap().active = 0;
        assert!(available(&plans, "r"));
    }
    #[test]
    fn memory_and_utf8() {
        assert!(weight(1024) * 9 <= BUDGET);
        assert_eq!(weight(usize::MAX), BUDGET);
        let s = "x".repeat(256 * 1024 - 1);
        let mut out = json!({"result":{"body":format!("{s}中文")}});
        clip_body(&mut out);
        assert_eq!(out["result"]["body"], s);
        assert_eq!(out["bodyClipped"], true);
    }
}
