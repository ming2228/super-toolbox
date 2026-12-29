use super::{super::catalog, Worker};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};
use tokio::sync::{oneshot, Mutex as AsyncMutex, OwnedMutexGuard};
use uuid::Uuid;

const BATCH_TTL: Duration = Duration::from_secs(120);

struct Parked {
    generation: Uuid,
    used: Instant,
    device: String,
    cards: Vec<String>,
    resume: oneshot::Sender<oneshot::Sender<Worker>>,
}

impl Parked {
    fn take(self) -> Option<oneshot::Receiver<Worker>> {
        let (tx, rx) = oneshot::channel();
        self.resume.send(tx).ok().map(|_| rx)
    }
}

struct Running {
    device: String,
    request: String,
}

#[derive(Default)]
struct Slot {
    gate: Arc<AsyncMutex<()>>,
    requests: BTreeMap<String, Option<oneshot::Sender<()>>>,
    running: Option<Running>,
    parked: Option<Parked>,
    batches: BTreeMap<String, Instant>,
}

impl Slot {
    fn protected(&self) -> bool {
        !self.requests.is_empty() || self.has_batch()
    }

    fn queued(&self) -> usize {
        self.requests.len() - usize::from(self.running.is_some())
    }

    fn has_batch(&self) -> bool {
        self.batches.values().any(|t| t.elapsed() < BATCH_TTL)
    }

    fn idle(&self) -> Option<&Parked> {
        self.parked
            .as_ref()
            .filter(|p| !self.protected() && !p.resume.is_closed())
    }

    fn release(&mut self) -> Result<Release, String> {
        if self.protected() {
            return Err("模型正在运行、排队或处理多页任务，请稍后重试".into());
        }
        let guard = self
            .gate
            .clone()
            .try_lock_owned()
            .map_err(|_| "模型正在释放")?;
        Ok(Release {
            _guard: guard,
            worker: self.parked.take().and_then(Parked::take),
        })
    }
}

type Slots = BTreeMap<String, Slot>;

fn slots() -> MutexGuard<'static, Slots> {
    static SLOTS: Mutex<Slots> = Mutex::new(BTreeMap::new());
    SLOTS.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn batch(id: &str, token: &str, begin: bool) -> Result<(), String> {
    if !catalog::IDS.contains(&id) || token.is_empty() || token.len() > 128 {
        return Err("模型或批次标识无效".into());
    }
    let mut slots = slots();
    let slot = slots.entry(id.to_owned()).or_default();
    slot.batches.retain(|_, t| t.elapsed() < BATCH_TTL);
    if begin {
        slot.batches.insert(token.to_owned(), Instant::now());
    } else if slot.batches.remove(token).is_some() {
        if let Some(p) = slot.parked.as_mut() {
            p.used = Instant::now();
        }
    }
    Ok(())
}

pub async fn statuses() -> Vec<Value> {
    slots()
        .iter()
        .filter_map(|(id, slot)| {
            let device = slot.running.as_ref().map(|r| &r.device).or_else(|| {
                slot.parked
                    .as_ref()
                    .filter(|p| !p.resume.is_closed())
                    .map(|p| &p.device)
            });
            if device.is_none() && !slot.protected() {
                return None;
            }
            Some(
                json!({"id":id,"device":device.map(String::as_str).unwrap_or_default(),
            "busy": slot.protected(),"queued":slot.queued(),"batch":slot.has_batch()}),
            )
        })
        .collect()
}

pub async fn cancel(id: &str, request_id: Option<&str>) -> Result<(), String> {
    let mut slots = slots();
    let Some(slot) = slots.get_mut(id) else {
        return Ok(());
    };
    let request = request_id.or_else(|| slot.running.as_ref().map(|r| r.request.as_str()));
    if let Some(tx) = request
        .and_then(|key| slot.requests.get_mut(key))
        .and_then(Option::take)
    {
        let _ = tx.send(());
    }
    Ok(())
}

// Register before awaiting the FIFO mutex. A dropped HTTP future immediately
// unregisters, whether it is waiting, loading a child or streaming its reply.
pub(super) struct Lease<'a> {
    id: &'a str,
    batch: Option<&'a str>,
    request: String,
    guard: Option<OwnedMutexGuard<()>>,
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        let mut slots = slots();
        let slot = slots.get_mut(self.id).unwrap();
        if self.guard.is_some() {
            slot.running = None;
            if let Some(t) = self.batch.and_then(|token| slot.batches.get_mut(token)) {
                *t = Instant::now();
            }
        }
        slot.requests.remove(&self.request);
    }
}

impl<'a> Lease<'a> {
    pub(super) async fn acquire(
        id: &'a str,
        batch: Option<&'a str>,
        request_id: Option<&str>,
    ) -> Result<
        (
            Self,
            oneshot::Receiver<()>,
            Option<oneshot::Receiver<Worker>>,
        ),
        String,
    > {
        let request = match request_id {
            Some(key) if key.is_empty() || key.len() > 128 => return Err("请求标识无效".into()),
            Some(key) => key.to_owned(),
            None => Uuid::new_v4().to_string(),
        };
        let (tx, mut rx) = oneshot::channel();
        let gate = {
            let mut slots = slots();
            let slot = slots.entry(id.to_owned()).or_default();
            if slot.requests.contains_key(&request) {
                return Err("该请求已在运行或排队".into());
            }
            slot.requests.insert(request.clone(), Some(tx));
            slot.gate.clone()
        };
        let mut lease = Lease {
            id,
            batch,
            request,
            guard: None,
        };
        let guard = tokio::select! {
            biased;
            _ = &mut rx => return Err("已取消推理".into()),
            guard = gate.lock_owned() => guard,
        };
        let mut slots = slots();
        let slot = slots.get_mut(id).unwrap();
        // Cancellation can win just after the mutex wakes. Leave the idle
        // process untouched until we know this request will actually run.
        if slot.requests[&lease.request].is_none() {
            return Err("已取消推理".into());
        }
        lease.guard = Some(guard);
        slot.running = Some(Running {
            device: String::new(),
            request: lease.request.clone(),
        });
        Ok((lease, rx, slot.parked.take().and_then(Parked::take)))
    }

    pub(super) fn device(&self, device: &str) {
        slots()
            .get_mut(self.id)
            .unwrap()
            .running
            .as_mut()
            .unwrap()
            .device = device.into();
    }

    pub(super) fn park(self, mut worker: Worker, idle: u64) {
        let id = self.id.to_owned();
        let generation = Uuid::new_v4();
        let (resume, mut wake) = oneshot::channel::<oneshot::Sender<Worker>>();
        slots().get_mut(&id).unwrap().parked = Some(Parked {
            generation,
            used: Instant::now(),
            device: worker.device.clone(),
            cards: worker.cards.clone(),
            resume,
        });
        // The task owns the child so shutting down Tokio drops idle processes too.
        tokio::spawn(async move {
            let idle = Duration::from_secs(idle);
            let mut delay = idle;
            loop {
                tokio::select! {
                    reply = &mut wake => {
                        if let Ok(reply) = reply { let _ = reply.send(worker); }
                        return;
                    }
                    _ = worker.server.child.wait() => return,
                    _ = tokio::time::sleep(delay) => {
                        let expired = {
                            let mut slots = slots();
                            let slot = slots.get_mut(&id).unwrap();
                            delay = Duration::from_secs(1);
                            if let Some(p) = slot.idle().filter(|p| p.generation == generation) {
                                delay = idle.saturating_sub(p.used.elapsed());
                                if delay.is_zero() { slot.parked.take(); }
                            }
                            delay.is_zero()
                        };
                        if expired {
                            let _ = worker.server.child.kill().await;
                            return;
                        }
                    }
                }
            }
        });
    }
}

struct Release {
    _guard: OwnedMutexGuard<()>,
    worker: Option<oneshot::Receiver<Worker>>,
}

impl Release {
    async fn stop(self) -> Result<(), String> {
        if let Some(worker) = self.worker {
            if let Ok(mut worker) = worker.await {
                worker
                    .server
                    .child
                    .kill()
                    .await
                    .map_err(|e| format!("释放模型失败：{e}"))?;
            }
        }
        Ok(())
    }
}

pub async fn unload(id: &str) -> Result<(), String> {
    let release = slots().get_mut(id).map(Slot::release).transpose()?;
    if let Some(release) = release {
        release.stop().await?;
    }
    Ok(())
}

fn oldest(slots: &Slots, cards: &[String]) -> Option<String> {
    slots
        .iter()
        .filter_map(|(id, slot)| {
            let p = slot.idle()?;
            (cards.is_empty() || cards.iter().any(|c| p.cards.contains(c))).then_some((p.used, id))
        })
        .min()
        .map(|(_, id)| id.clone())
}

pub(super) async fn reclaim(cards: &[String]) -> Result<bool, String> {
    let release = {
        let mut slots = slots();
        let Some(id) = oldest(&slots, cards) else {
            return Ok(false);
        };
        slots.get_mut(&id).unwrap().release()?
    };
    release.stop().await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn queues_are_fifo_and_cancellation_is_local() {
        let (first, cancelled, _) = Lease::acquire("queue-a", None, Some("first"))
            .await
            .unwrap();
        let (other, mut unrelated, _) = Lease::acquire("queue-b", None, None).await.unwrap();
        let mut second = Box::pin(Lease::acquire("queue-a", None, Some("second")));
        let mut dropped = Box::pin(Lease::acquire("queue-a", None, Some("dropped")));
        let mut aborted = Box::pin(Lease::acquire("queue-a", None, Some("aborted")));
        let mut third = Box::pin(Lease::acquire("queue-a", None, Some("third")));
        for request in [&mut second, &mut dropped, &mut aborted, &mut third] {
            tokio::select! {
                biased;
                _ = request => panic!("request bypassed queue"),
                _ = tokio::task::yield_now() => {}
            }
        }
        assert_eq!(slots()["queue-a"].queued(), 4);
        drop(dropped);
        cancel("queue-a", Some("aborted")).await.unwrap();
        assert_eq!(aborted.await.err().as_deref(), Some("已取消推理"));
        assert!(Lease::acquire("queue-a", None, Some("second"))
            .await
            .is_err());
        assert_eq!(slots()["queue-a"].queued(), 2);
        assert!(unload("queue-a").await.is_err());
        cancel("queue-a", Some("first")).await.unwrap();
        cancelled.await.unwrap();
        assert!(matches!(
            unrelated.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        drop(first);
        let (next, _, _) = second.await.unwrap();
        assert_eq!(slots()["queue-a"].queued(), 1);
        drop(next);
        drop(third.await.unwrap());
        drop(other);
        assert!(!slots()["queue-a"].protected());
        unload("queue-a").await.unwrap();
    }

    #[test]
    fn lru_skips_batches_queues_and_unrelated_cards() {
        let mut slots = Slots::new();
        let mut receivers = Vec::new();
        for (id, age, card) in [
            ("recent", 1, "cuda:1"),
            ("old", 2, "cuda:0"),
            ("queued", 3, "cuda:1"),
            ("batch", 4, "cuda:1"),
        ] {
            let (resume, rx) = oneshot::channel();
            receivers.push(rx);
            let parked = Parked {
                generation: Uuid::new_v4(),
                used: Instant::now() - Duration::from_secs(age),
                cards: vec![card.into()],
                device: card.into(),
                resume,
            };
            slots.insert(
                id.into(),
                Slot {
                    parked: Some(parked),
                    ..Default::default()
                },
            );
        }
        slots
            .get_mut("queued")
            .unwrap()
            .requests
            .insert("q".into(), None);
        let batch = slots.get_mut("batch").unwrap();
        batch.batches.insert("pages".into(), Instant::now());
        assert!(batch.release().is_err());
        assert_eq!(oldest(&slots, &[]).as_deref(), Some("old"));
        assert_eq!(
            oldest(&slots, &["cuda:1".into()]).as_deref(),
            Some("recent")
        );
        slots
            .get_mut("batch")
            .unwrap()
            .batches
            .insert("pages".into(), Instant::now() - BATCH_TTL);
        assert_eq!(oldest(&slots, &[]).as_deref(), Some("batch"));
        drop(receivers);
        assert_eq!(oldest(&slots, &[]), None);
    }
}
