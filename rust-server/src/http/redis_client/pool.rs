use super::Error;
use lru::LruCache;
use redis::{aio::MultiplexedConnection, ConnectionInfo};
use ring::hmac;
use serde_json::Value;
use std::{
    num::NonZeroUsize,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::{sync::OnceCell, time::Instant};

const IDLE: Duration = Duration::from_secs(300);
const CAPACITY: usize = 32;
type Key = [u8; 32];
type Slot = Arc<OnceCell<MultiplexedConnection>>;

static SECRET: LazyLock<hmac::Key> = LazyLock::new(|| {
    hmac::Key::generate(hmac::HMAC_SHA256, &ring::rand::SystemRandom::new())
        .expect("secure randomness for Redis connection keys")
});

fn key(cfg: &Value, info: &ConnectionInfo) -> Key {
    let settings = &info.redis;
    let bytes = serde_json::to_vec(&(
        &cfg["id"],
        format!("{:?}", info.addr),
        settings.db,
        &settings.username,
        &settings.password,
        format!("{:?}", settings.protocol),
    ))
    .expect("serializable Redis settings");
    hmac::sign(&SECRET, &bytes).as_ref().try_into().unwrap()
}

struct Pool {
    entries: LruCache<Key, (Instant, Slot, String)>,
    cleanup: Option<tokio::task::JoinHandle<()>>,
}

static POOL: LazyLock<Mutex<Pool>> = LazyLock::new(|| {
    Mutex::new(Pool {
        entries: LruCache::new(NonZeroUsize::new(CAPACITY).unwrap()),
        cleanup: None,
    })
});

impl Pool {
    fn expire(&mut self, now: Instant) -> Option<Instant> {
        while let Some((_, (deadline, _, _))) = self.entries.peek_lru() {
            if *deadline > now {
                return Some(*deadline);
            }
            self.entries.pop_lru();
        }
        None
    }

    fn slot(&mut self, key: Key, id: &str) -> Slot {
        let now = Instant::now();
        self.expire(now);
        if self.cleanup.as_ref().is_none_or(|task| task.is_finished()) {
            self.cleanup = Some(tokio::spawn(async {
                loop {
                    let deadline = {
                        let mut pool = POOL.lock().unwrap();
                        let Some(next) = pool.expire(Instant::now()) else {
                            pool.cleanup = None;
                            return;
                        };
                        next
                    };
                    tokio::time::sleep_until(deadline).await;
                }
            }));
        }
        let (deadline, slot, _) = self
            .entries
            .get_or_insert_mut(key, || (now, Slot::default(), id.to_owned()));
        *deadline = now + IDLE;
        slot.clone()
    }
}

pub(crate) fn clear() {
    POOL.lock().unwrap().entries.clear();
}

pub(crate) fn clear_account(id: &str) {
    let mut pool = POOL.lock().unwrap();
    let keys: Vec<_> = pool
        .entries
        .iter()
        .filter_map(|(key, (_, _, account))| (account == id).then_some(*key))
        .collect();
    for key in keys {
        pool.entries.pop(&key);
    }
}

pub(super) struct Lease(Option<(Key, Slot)>);

impl Lease {
    pub(super) fn on_error(&self, error: &Error) -> bool {
        let Some((key, slot)) = &self.0 else {
            return false;
        };
        let Some(err) = error.downcast_ref::<redis::RedisError>() else {
            return false;
        };
        if err.is_io_error() || err.is_unrecoverable_error() {
            // A late error from an old connection must not evict its replacement.
            let mut pool = POOL.lock().unwrap();
            if pool
                .entries
                .peek(key)
                .is_some_and(|(_, current, _)| Arc::ptr_eq(slot, current))
            {
                pool.entries.pop(key);
            }
        }
        err.is_connection_dropped()
    }
}

async fn connect(info: ConnectionInfo) -> Result<MultiplexedConnection, Error> {
    Ok(redis::Client::open(info)?
        .get_multiplexed_async_connection()
        .await?)
}

pub(super) async fn acquire(
    cfg: &Value,
    info: ConnectionInfo,
    action: &str,
) -> Result<(MultiplexedConnection, Lease), Error> {
    let id = cfg["id"].as_str().unwrap_or_default();
    if action == "test" || id.is_empty() {
        return Ok((connect(info).await?, Lease(None)));
    }
    let key = key(cfg, &info);
    let slot = POOL.lock().unwrap().slot(key, id);
    let conn = slot.get_or_try_init(|| connect(info)).await?.clone();
    Ok((conn, Lease(Some((key, slot)))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn separate_accounts_databases_and_credentials() {
        let cfg = json!({"id":"a"});
        let mut info = ConnectionInfo {
            addr: redis::ConnectionAddr::Tcp("localhost".into(), 6379),
            redis: Default::default(),
        };
        let first = key(&cfg, &info);
        assert_ne!(first, key(&json!({"id":"b"}), &info));
        info.redis.db = 1;
        assert_ne!(first, key(&cfg, &info));
        info.redis.db = 0;
        info.redis.password = Some("test".into());
        assert_ne!(first, key(&cfg, &info));
    }

    #[tokio::test]
    async fn reuse_refreshes_lru_and_old_errors_preserve_replacements() {
        let key = [0; 32];
        let lease = {
            let mut pool = POOL.lock().unwrap();
            let old = pool.slot(key, "a");
            for i in 1..CAPACITY {
                pool.slot([i as u8; 32], "b");
            }
            assert!(Arc::ptr_eq(&old, &pool.slot(key, "a")));
            pool.slot([255; 32], "a");
            assert!(!pool.entries.contains(&[1; 32]));
            assert!(pool.entries.contains(&key));
            pool.entries.pop(&key);
            pool.slot(key, "a");
            Lease(Some((key, old)))
        };
        let dropped: Error =
            redis::RedisError::from(std::io::Error::from(std::io::ErrorKind::BrokenPipe)).into();
        assert!(lease.on_error(&dropped));
        assert!(POOL.lock().unwrap().entries.contains(&key));
        clear_account("a");
        let mut pool = POOL.lock().unwrap();
        assert!(!pool.entries.contains(&key));
        assert!(!pool.entries.contains(&[255; 32]));
        assert!(pool.entries.contains(&[2; 32]));
        pool.expire(Instant::now() + IDLE);
        assert!(pool.entries.is_empty());
    }
}
