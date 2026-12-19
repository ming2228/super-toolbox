use super::*;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, io::Write, sync::atomic::AtomicUsize};

pub(super) struct Job {
    id: String,
    pub cancel: AtomicBool,
    progress: AtomicUsize,
    index_files: Vec<usize>,
    outcome: Mutex<Option<Result<Value>>>,
}
#[derive(Serialize, Deserialize)]
struct Hits {
    count: usize,
    runs: Vec<usize>,
}
impl Hits {
    fn valid(&self, total: usize) -> bool {
        let mut last = 0;
        let mut count = 0;
        for pair in self.runs.chunks_exact(2) {
            if pair[0] <= last || pair[1] < pair[0] || pair[1] > total {
                return false;
            }
            count += pair[1] - pair[0] + 1;
            last = pair[1];
        }
        self.runs.len() % 2 == 0 && self.count == count
    }
    fn numbers(&self, offset: &mut usize, limit: usize) -> Vec<usize> {
        let mut result = Vec::new();
        for pair in self.runs.chunks_exact(2) {
            let length = pair[1] - pair[0] + 1;
            if *offset >= length {
                *offset -= length;
                continue;
            }
            result.extend((pair[0] + *offset..=pair[1]).take(limit - result.len()));
            *offset = 0;
            if result.len() == limit {
                break;
            }
        }
        result
    }
}
pub(super) struct Search {
    id: String,
    query: Value,
    files: BTreeMap<usize, Hits>,
}

impl Source {
    pub(super) fn start(
        self: Arc<Self>,
        body: Value,
        scans: Arc<tokio::sync::Semaphore>,
    ) -> Result<Value> {
        let id = body["job"].as_str().ok_or("缺少任务编号")?;
        Uuid::parse_str(id).map_err(err)?;
        let index_files = if body["method"] == "search" {
            body["fileIds"]
                .as_array()
                .ok_or("未选择日志")?
                .iter()
                .map(num)
                .collect::<Result<Vec<_>>>()?
        } else {
            Vec::new()
        };
        let job = Arc::new(Job {
            index_files,
            id: id.into(),
            cancel: AtomicBool::new(false),
            progress: AtomicUsize::new(0),
            outcome: Mutex::default(),
        });
        if let Some(old) = self.job.lock().map_err(err)?.replace(job.clone()) {
            old.cancel.store(true, Ordering::Release);
        }
        tokio::spawn(async move {
            let Ok(permit) = scans.acquire_owned().await else {
                return;
            };
            let worker = job.clone();
            let result = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                self.execute(&body, &worker)
            })
            .await
            .map_err(err)
            .and_then(|x| x);
            if let Ok(mut slot) = job.outcome.lock() {
                *slot = Some(result);
            }
        });
        Ok(Value::Null)
    }
    pub(super) fn status(&self, b: &Value) -> Result<Value> {
        let current = self.job.lock().map_err(err)?;
        let job = current
            .as_ref()
            .filter(|j| b["job"] == j.id)
            .ok_or("日志任务已失效")?;
        if b["method"] == "cancel" {
            job.cancel.store(true, Ordering::Release);
            return Ok(Value::Null);
        }
        let output = job.outcome.lock().map_err(err)?;
        match output.as_ref() {
            Some(value) => Ok(json!({"done":true,"percent":100,"value":value.clone()?})),
            None => {
                let mut percent = job.progress.load(Ordering::Relaxed);
                if !job.index_files.is_empty() {
                    // A preview can already be building the same sparse index.
                    let mut size = 0u128;
                    let mut read = 0u128;
                    for log in job.index_files.iter().filter_map(|&id| self.files.get(id)) {
                        size += log.size as u128;
                        read += log.indexed.load(Ordering::Relaxed) as u128;
                    }
                    percent = percent / 2 + (read * 50 / size.max(1)) as usize;
                }
                Ok(json!({"done":false,"percent":percent.min(99)}))
            }
        }
    }
    fn execute(&self, b: &Value, job: &Job) -> Result<Value> {
        let check = || {
            if job.cancel.load(Ordering::Relaxed) || self.closed.load(Ordering::Relaxed) {
                Err("已停止")
            } else {
                Ok(())
            }
        };
        check()?;
        let ids = b["fileIds"]
            .as_array()
            .ok_or("未选择日志")?
            .iter()
            .map(num)
            .collect::<Result<std::collections::BTreeSet<_>>>()?;
        if ids.is_empty() {
            return Err("未选择日志".into());
        }
        let search = b["method"] == "search";
        let mut search_result = Search {
            id: job.id.clone(),
            query: b["query"].clone(),
            files: BTreeMap::new(),
        };
        let mut pending = Vec::new();
        let mut paths = BTreeMap::new();
        let mut cached = 0;
        for &id in &ids {
            check()?;
            let file = self.files.get(id).ok_or("文件不存在")?;
            file.check(&self.root)?;
            if search {
                let index = file.index(&self.root, &job.cancel)?;
                let key = hash(format!("v1:{}:{}", index.digest, b["query"]).as_bytes());
                let path = self.cache.join(format!("{key}.json"));
                if let Some(hits) = FileCache::load(&path, index.lines) {
                    cached += 1;
                    search_result.files.insert(id, hits);
                    continue;
                }
                paths.insert(id, path);
            }
            pending.push((id, file.path.clone()));
        }
        if !pending.is_empty() {
            check()?;
            let value = scan::run(&pending, b, &job.cancel, &job.progress)?;
            check()?;
            for (id, _) in &pending {
                self.files[*id].check(&self.root)?;
            }
            let rows = match value {
                scan::Output::Locate(candidates) => return Ok(candidates),
                scan::Output::Search(rows) => rows,
            };
            for (id, runs) in rows {
                check()?;
                let count = runs.chunks_exact(2).map(|pair| pair[1] - pair[0] + 1).sum();
                let hits = Hits { count, runs };
                let path = paths.get(&id).ok_or("缺少日志索引")?;
                FileCache::save(path, &hits);
                search_result.files.insert(id, hits);
            }
        }
        check()?;
        let total: usize = search_result.files.values().map(|h| h.count).sum();
        let files = search_result
            .files
            .iter()
            .map(|(id, h)| json!({"fileId":id,"digest":job.id,"count":h.count}))
            .collect::<Vec<_>>();
        *self.search.lock().map_err(err)? = Some(search_result);
        Ok(json!({"total":total,"cachedFiles":cached,"query":b["query"],"files":files}))
    }
    pub(super) fn rows(&self, b: &Value) -> Result<Value> {
        let mut offset = num(&b["offset"])?;
        let limit = num(&b["limit"])?.min(100);
        let search = self.search.lock().map_err(err)?;
        let search = search
            .as_ref()
            .filter(|s| b["job"] == s.id)
            .ok_or("搜索结果已失效")?;
        let mut rows = Vec::new();
        for (&id, hits) in &search.files {
            if rows.len() == limit {
                break;
            }
            if offset >= hits.count {
                offset -= hits.count;
                continue;
            }
            let numbers = hits.numbers(&mut offset, limit - rows.len());
            self.files[id].rows(
                &self.root,
                id,
                &numbers,
                &self.closed,
                &search.query,
                &mut rows,
            )?;
        }
        Ok(Value::Array(rows))
    }
    pub(super) fn clear_cache(&self) -> Result<usize> {
        let mut count = 0;
        if !self.cache.exists() {
            return Ok(0);
        }
        for entry in fs::read_dir(&self.cache).map_err(err)? {
            let entry = entry.map_err(err)?;
            if entry.file_type().map_err(err)?.is_file()
                && entry
                    .file_name()
                    .to_str()
                    .and_then(|s| s.strip_suffix(".json"))
                    .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                fs::remove_file(entry.path()).map_err(err)?;
                count += 1;
            }
        }
        Ok(count)
    }
}
// Only compressed line ranges go on disk. Neither source text nor search
// terms are persisted. A missing or damaged cache is a cache miss.
struct FileCache;
impl FileCache {
    fn load(path: &Path, lines: usize) -> Option<Hits> {
        if !path.is_file() || path.is_symlink() {
            return None;
        }
        let hits: Hits = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
        hits.valid(lines).then_some(hits)
    }
    fn save(path: &Path, hits: &Hits) {
        let Some(dir) = path.parent() else {
            return;
        };
        if fs::create_dir_all(dir).is_err() {
            return;
        }
        if let Ok(mut file) = tempfile::NamedTempFile::new_in(dir) {
            if serde_json::to_writer(file.as_file_mut(), hits).is_ok() && file.flush().is_ok() {
                let _ = file.persist(path);
            }
        }
    }
}
