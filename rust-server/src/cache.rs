use lru::LruCache;
use rusqlite::{params, Connection, OptionalExtension};
use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

/// Separate from Node's cache.db. Only non-sensitive derived values belong here.
pub struct Cache {
    db: Connection,
    hot: LruCache<String, (String, i64)>,
    bytes: usize,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

impl Cache {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let db = Connection::open(path)?;
        db.execute_batch("PRAGMA journal_mode=WAL;
          CREATE TABLE IF NOT EXISTS entries(key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS expires_idx ON entries(expires);")?;
        let mut cache = Self {
            db,
            hot: LruCache::unbounded(),
            bytes: 0,
        };
        cache.sweep()?;
        Ok(cache)
    }

    fn forget(&mut self, key: &str) {
        if let Some((v, _)) = self.hot.pop(key) {
            self.bytes -= key.len() + v.len();
        }
    }
    fn remember(&mut self, key: &str, value: &str, expires: i64) {
        self.forget(key);
        let size = key.len() + value.len();
        const LIMIT: usize = 8 * 1024 * 1024;
        if size > LIMIT {
            return;
        }
        while self.bytes + size > LIMIT || self.hot.len() >= 512 {
            if let Some((k, (v, _))) = self.hot.pop_lru() {
                self.bytes -= k.len() + v.len();
            }
        }
        self.hot.put(key.into(), (value.into(), expires));
        self.bytes += size;
    }
    pub fn set(&mut self, key: &str, value: &str, ttl: u32) -> rusqlite::Result<()> {
        let expires = now() + i64::from(ttl);
        self.db.execute(
            "INSERT OR REPLACE INTO entries VALUES (?1,?2,?3)",
            params![key, value, expires],
        )?;
        self.remember(key, value, expires);
        Ok(())
    }
    pub fn get(&mut self, key: &str) -> rusqlite::Result<Option<String>> {
        let time = now();
        if let Some((value, expiry)) = self.hot.get(key) {
            if *expiry > time {
                return Ok(Some(value.clone()));
            }
            self.forget(key);
        }
        let row: Option<(String, i64)> = self
            .db
            .query_row(
                "SELECT value,expires FROM entries WHERE key=?1 AND expires>?2",
                params![key, time],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        Ok(row.map(|(value, expiry)| {
            self.remember(key, &value, expiry);
            value
        }))
    }
    pub fn sweep(&mut self) -> rusqlite::Result<()> {
        let time = now();
        self.db
            .execute("DELETE FROM entries WHERE expires<=?1", [time])?;
        let expired: Vec<_> = self
            .hot
            .iter()
            .filter(|(_, (_, end))| *end <= time)
            .map(|(key, _)| key.clone())
            .collect();
        for key in expired {
            self.forget(&key)
        }
        Ok(())
    }
}
#[test]
fn eviction_expiration_and_restart() {
    let file = std::env::temp_dir().join(format!("{}.db", uuid::Uuid::new_v4()));
    {
        let mut cache = Cache::open(&file).unwrap();
        for n in 0..513 {
            cache.set(&n.to_string(), "value", 300).unwrap();
        }
        assert!(!cache.hot.contains("0"));
        assert_eq!(cache.get("0").unwrap().as_deref(), Some("value"));
        cache.set("0", "expire", 0).unwrap();
        assert_eq!(cache.get("0").unwrap(), None);
    }
    assert_eq!(
        Cache::open(&file).unwrap().get("1").unwrap().as_deref(),
        Some("value")
    );
    std::fs::remove_file(file).unwrap();
}
