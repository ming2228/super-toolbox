// Keep raw logs readable with ordinary text tools. A fixed-width side index
// lets the UI page in either direction without loading whole shards. Preserve
// changed redaction views at capture time, including multiline masking state.
use super::{
    files,
    logs::{LogText, Mode},
};
use ring::digest::{digest, SHA256};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
};

const LIMIT: u64 = 100 * 1024 * 1024;
const HEADER: u64 = 48; // UUID and SHA-256 of the owning configuration id
const RECORD: u64 = 49; // stream, shard, raw offset/length, masked offset and two lengths
const READ: &str = "读取运行日志失败，请检查项目日志目录";
const WRITE: &str = "无法写入运行日志，请检查项目日志目录、权限和磁盘空间";
// Only a successful replacement retires the previous writer for this mode.
static ROTATE: Mutex<BTreeMap<PathBuf, Weak<AtomicBool>>> = Mutex::new(BTreeMap::new());

fn prefix(debug: bool) -> &'static str {
    if debug {
        "debug-run"
    } else {
        "run"
    }
}
fn shard(name: &str, p: &str) -> bool {
    name.strip_prefix(p)
        .and_then(|s| s.strip_prefix('-'))
        .and_then(|s| s.strip_suffix(".log"))
        .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
}

fn exists(path: &Path, dir: bool) -> io::Result<bool> {
    files::exists(path, dir).map_err(io::Error::other)
}

fn open(path: &Path, new: bool) -> io::Result<File> {
    if !exists(path.parent().ok_or_else(|| io::Error::other(READ))?, true)?
        || (!new && !exists(path, false)?)
    {
        return Err(io::Error::other(READ));
    }
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let f = options.create_new(new).write(new).read(!new).open(path)?;
    let meta = f.metadata()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(io::Error::other(READ));
        }
    }
    if !meta.is_file() || !exists(path, false)? {
        return Err(io::Error::other(READ));
    }
    Ok(f)
}

fn remove(path: &Path) -> io::Result<()> {
    if exists(path, false)? {
        fs::remove_file(path)?;
    }
    Ok(())
}

pub(super) struct Journal {
    active: Arc<AtomicBool>,
    generation: String,
    base: PathBuf,
    p: &'static str,
    index: File,
    masks: File,
    raw: File,
    seq: u64,
    shard: u64,
    bytes: u64,
    masked: u64,
    limit: u64,
}

impl Journal {
    pub(super) fn start(root: &Path, debug: bool, id: &str) -> Result<Self, &'static str> {
        let mut writers = ROTATE.lock().unwrap();
        files::ignore_logs(root).map_err(|_| WRITE)?;
        let journal =
            Self::create(root.join(".super-toolbox"), prefix(debug), id).map_err(|_| WRITE)?;
        writers.retain(|_, w| w.strong_count() != 0);
        if let Some(old) = writers
            .insert(root.join(prefix(debug)), Arc::downgrade(&journal.active))
            .and_then(|w| w.upgrade())
        {
            old.store(false, Ordering::Release);
        }
        Ok(journal)
    }

    fn create(base: PathBuf, p: &'static str, id: &str) -> io::Result<Self> {
        let logs = base.join("logs");
        let local = base.join("local");
        for dir in [&logs, &local] {
            if !exists(dir, true)? {
                let mut builder = fs::DirBuilder::new();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    builder.mode(0o700);
                }
                builder.create(dir)?;
                if !exists(dir, true)? {
                    return Err(io::Error::other(WRITE));
                }
            }
        }
        let idx = local.join(format!("{p}.idx"));
        let mask = local.join(format!("{p}.mask"));
        // Unlink before creating. Old open handles cannot append to new files.
        let mut obsolete = vec![idx.clone(), mask.clone()];
        for entry in fs::read_dir(&logs)? {
            let entry = entry?;
            if entry
                .file_name()
                .to_str()
                .is_some_and(|name| shard(name, p))
            {
                obsolete.push(entry.path());
            }
        }
        for path in &obsolete {
            exists(path, false)?;
        }
        for path in obsolete {
            remove(&path)?;
        }
        let raw = open(&logs.join(format!("{p}-0.log")), true)?;
        let masks = open(&mask, true)?;
        let mut index = open(&idx, true)?;
        let generation = uuid::Uuid::new_v4();
        index.write_all(generation.as_bytes())?;
        index.write_all(digest(&SHA256, id.as_bytes()).as_ref())?;
        Ok(Self {
            active: Arc::new(AtomicBool::new(true)),
            base,
            p,
            generation: generation.to_string(),
            raw,
            index,
            masks,
            seq: 0,
            shard: 0,
            bytes: 0,
            masked: 0,
            limit: LIMIT,
        })
    }

    pub(super) fn generation(&self) -> &str {
        &self.generation
    }

    pub(super) fn append(
        &mut self,
        seq: u64,
        stream: &str,
        line: &LogText,
    ) -> Result<(), &'static str> {
        if !self.active.load(Ordering::Acquire) {
            return Err("同一项目的其他配置已接管此模式的日志文件，当前实例仅保留内存日志");
        }
        self.write(seq, stream, line).map_err(|_| WRITE)
    }

    fn write(&mut self, seq: u64, stream: &str, line: &LogText) -> io::Result<()> {
        if self.seq.checked_add(1) != Some(seq) {
            return Err(io::Error::other(WRITE));
        }
        let raw = line.get(Mode::Raw);
        let len = raw.len() as u64;
        if self.bytes > 0 && self.bytes + len + 1 > self.limit {
            let _guard = ROTATE.lock().unwrap();
            let path = self.base.join(format!("local/{}.idx", self.p));
            if header(&mut open(&path, false)?)?.0 != self.generation {
                return Err(io::Error::other(WRITE));
            }
            self.shard += 1;
            self.raw = open(
                &self
                    .base
                    .join(format!("logs/{}-{}.log", self.p, self.shard)),
                true,
            )?;
            self.bytes = 0;
        }
        self.raw.write_all(raw.as_bytes())?;
        self.raw.write_all(b"\n")?;
        let sensitive = line.get(Mode::Sensitive);
        let strict = line.get(Mode::Strict);
        let mut delta = |view: &str, prior: &str| -> io::Result<u64> {
            if view == prior {
                return Ok(0);
            }
            self.masks.write_all(view.as_bytes())?;
            Ok(view.len() as u64)
        };
        let a = delta(sensitive, raw)?;
        let b = delta(strict, sensitive)?;
        let mut record = [0u8; RECORD as usize];
        record[0] = match stream {
            "out" => 0,
            "err" => 1,
            _ => 2,
        };
        for (slot, v) in
            record[1..]
                .chunks_exact_mut(8)
                .zip([self.shard, self.bytes, len, self.masked, a, b])
        {
            slot.copy_from_slice(&v.to_le_bytes());
        }
        // Publish only after both the text and its redaction views are available.
        self.index.write_all(&record)?;
        self.masked += a + b;
        self.bytes += len + 1;
        self.seq = seq;
        Ok(())
    }
}

fn header(f: &mut File) -> io::Result<(String, [u8; 32])> {
    let mut bytes = [0; 16];
    let mut owner = [0; 32];
    f.read_exact(&mut bytes)?;
    f.read_exact(&mut owner)?;
    Ok((uuid::Uuid::from_bytes(bytes).to_string(), owner))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Page {
    pub(super) generation: String,
    pub(super) latest: u64,
    pub(super) lines: Vec<Value>,
    pub(super) has_older: bool,
    pub(super) has_newer: bool,
}

// Read a window in the requested direction. A negative search over a large
// file should not make a seek, metadata query and read syscall for every line.
struct Window {
    file: File,
    size: u64,
    backwards: bool,
    start: u64,
    bytes: Vec<u8>,
}
impl Window {
    fn new(file: File, backwards: bool) -> io::Result<Self> {
        Ok(Self {
            size: file.metadata()?.len(),
            file,
            backwards,
            start: 0,
            bytes: Vec::new(),
        })
    }
    fn slice(&mut self, offset: u64, len: u64) -> io::Result<&[u8]> {
        let end = offset
            .checked_add(len)
            .filter(|v| *v <= self.size)
            .ok_or_else(|| io::Error::other(READ))?;
        if offset < self.start || end > self.start + self.bytes.len() as u64 {
            let (begin, finish) = if self.backwards {
                (offset.saturating_sub(65536), end)
            } else {
                (offset, end.saturating_add(65536).min(self.size))
            };
            let n = usize::try_from(finish - begin).map_err(io::Error::other)?;
            self.file.seek(SeekFrom::Start(begin))?;
            self.bytes.clear();
            self.bytes.try_reserve(n).map_err(io::Error::other)?;
            Read::by_ref(&mut self.file)
                .take(n as u64)
                .read_to_end(&mut self.bytes)?;
            if self.bytes.len() != n {
                return Err(io::Error::other(READ));
            }
            self.start = begin;
        }
        Ok(&self.bytes[(offset - self.start) as usize..(end - self.start) as usize])
    }
}
fn text(file: &mut Window, offset: u64, len: u64) -> io::Result<&str> {
    std::str::from_utf8(file.slice(offset, len)?).map_err(io::Error::other)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn read(
    root: &Path,
    debug: bool,
    id: &str,
    after: u64,
    before: Option<u64>,
    until: Option<u64>,
    query: &str,
    mode: Mode,
    limit: usize,
) -> Result<Option<Page>, &'static str> {
    let p = prefix(debug);
    let base = root.join(".super-toolbox");
    let path = base.join(format!("local/{p}.idx"));
    let load = || -> io::Result<Option<Page>> {
        if !exists(root, true)?
            || !exists(&base, true)?
            || !exists(&base.join("local"), true)?
            || !exists(&path, false)?
        {
            return Ok(None);
        }
        let mut index = open(&path, false)?;
        let (generation, owner) = header(&mut index)?;
        if owner != digest(&SHA256, id.as_bytes()).as_ref() {
            return Ok(None);
        }
        let reverse = before.is_some();
        let mut index = Window::new(index, reverse)?;
        let latest = index.size.saturating_sub(HEADER) / RECORD;
        let mut masks = Window::new(open(&base.join(format!("local/{p}.mask")), false)?, reverse)?;
        let end = latest.min(until.unwrap_or(u64::MAX));
        let hi = end.min(before.unwrap_or(u64::MAX).saturating_sub(1));
        let needle = query.to_lowercase();
        let mut lines = Vec::new();
        let mut current: Option<(u64, Window)> = None;
        let mut has_older = after > 0;
        let mut has_newer = hi < end;
        for pos in after..hi {
            let seq = if reverse { hi - (pos - after) } else { pos + 1 };
            let record = index.slice(HEADER + (seq - 1) * RECORD, RECORD)?;
            let stream = match record[0] {
                0 => "out",
                1 => "err",
                _ => "system",
            };
            let [part, start, len, masked, a, b] = std::array::from_fn(|i| {
                u64::from_le_bytes(record[1 + i * 8..9 + i * 8].try_into().unwrap())
            });
            let line = match mode {
                Mode::Strict if b != 0 => text(
                    &mut masks,
                    masked
                        .checked_add(a)
                        .ok_or_else(|| io::Error::other(READ))?,
                    b,
                )?,
                Mode::Strict | Mode::Sensitive if a != 0 => text(&mut masks, masked, a)?,
                _ => {
                    if current.as_ref().map(|pair| pair.0) != Some(part) {
                        current = Some((
                            part,
                            Window::new(
                                open(&base.join(format!("logs/{p}-{part}.log")), false)?,
                                reverse,
                            )?,
                        ));
                    }
                    text(&mut current.as_mut().unwrap().1, start, len)?
                }
            };
            if !needle.is_empty() && !line.to_lowercase().contains(&needle) {
                continue;
            }
            if lines.len() >= limit {
                if reverse {
                    has_older = true;
                } else {
                    has_newer = true;
                }
                break;
            }
            lines.push(json!({"stream":stream,"seq":seq,"text":line}));
        }
        if reverse {
            lines.reverse();
        }
        if header(&mut open(&path, false)?)?.0 != generation {
            return Err(io::Error::other(READ));
        }
        Ok(Some(Page {
            generation,
            latest,
            lines,
            has_older,
            has_newer,
        }))
    };
    load().map_err(|_| READ)
}

#[cfg(test)]
mod tests {
    use super::super::logs::{drain, Encoding, Redactor};
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn oversized_line_is_whole_and_redaction_survives_reopen() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let mut job = Journal::start(&root, false, "api").unwrap();
        job.limit = 10;
        let long = "内容".repeat(32768);
        let input = format!("one\n{long}\npassword=example\nlast\n");
        let lines = Mutex::new(Vec::new());
        let (bytes, _, errors) = encoding_rs::GBK.encode(&input);
        assert!(!errors);
        drain(
            &bytes[..],
            Encoding::Gbk,
            Arc::new(Redactor::default()),
            |line| lines.lock().unwrap().push(line),
        )
        .await;
        for (i, line) in lines.into_inner().unwrap().iter().enumerate() {
            job.append(i as u64 + 1, "out", line).unwrap();
        }
        let generation = job.generation().to_string();
        drop(job);
        let logs = root.join(".super-toolbox/logs");
        assert_eq!(
            fs::read_to_string(logs.join("run-1.log")).unwrap(),
            format!("{long}\n")
        );
        assert_eq!(
            fs::read_to_string(logs.join("run-2.log")).unwrap(),
            "password=example\n"
        );
        let page = |after, before, until, query: &str, mode| {
            read(&root, false, "api", after, before, until, query, mode, 2)
                .unwrap()
                .unwrap()
        };
        let tail = page(0, Some(u64::MAX), None, "", Mode::Strict);
        assert!(tail.has_older && !tail.has_newer);
        assert_eq!(tail.latest, 4);
        assert_eq!(tail.generation, generation);
        assert_eq!(tail.lines[0]["seq"], 3);
        assert!(!tail.lines[0]["text"].as_str().unwrap().contains("example"));
        let prev = page(0, Some(3), None, "", Mode::Raw);
        assert!(!prev.has_older && prev.has_newer);
        assert_eq!(prev.lines[1]["text"], long);
        assert_eq!(page(1, None, Some(3), "", Mode::Raw).lines[1]["seq"], 3);
        assert_eq!(page(0, None, None, "EXAMPLE", Mode::Raw).lines.len(), 1);
        assert!(page(0, None, None, "example", Mode::Sensitive)
            .lines
            .is_empty());
        assert!(read(&root, false, "other", 0, None, None, "", Mode::Raw, 2)
            .unwrap()
            .is_none());
    }

    #[test]
    fn clean_only_numbered_shards_and_reject_stale_rotation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let logs = root.join(".super-toolbox/logs");
        let mut old = Journal::start(&root, true, "first").unwrap();
        old.limit = 500;
        old.append(1, "out", &"test".to_string().into()).unwrap();
        for name in [
            "run-0.log",
            "debug-run-01.log",
            "debug-run-.log",
            "debug-run-8.log.bak",
            "other.log",
        ] {
            fs::write(logs.join(name), "keep").unwrap();
        }
        let mut new = Journal::start(&root, true, "second").unwrap();
        assert!(old.append(2, "out", &"late".to_string().into()).is_err());
        new.append(1, "err", &"new".to_string().into()).unwrap();
        assert_eq!(
            fs::read_to_string(logs.join("debug-run-0.log")).unwrap(),
            "new\n"
        );
        assert!(!logs.join("debug-run-01.log").exists());
        for name in [
            "run-0.log",
            "debug-run-.log",
            "debug-run-8.log.bak",
            "other.log",
        ] {
            assert_eq!(fs::read_to_string(logs.join(name)).unwrap(), "keep");
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symbolic_links_before_deleting_shards() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let base = root.join(".super-toolbox");
        fs::create_dir(&base).unwrap();
        fs::write(root.join("run-0.log"), "other").unwrap();
        std::os::unix::fs::symlink(&root, base.join("logs")).unwrap();
        assert!(Journal::start(&root, false, "id").is_err());
        assert_eq!(fs::read_to_string(root.join("run-0.log")).unwrap(), "other");
    }
}
