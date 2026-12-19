// Only sparse checkpoints live in memory. Page/row reads seek to the
// preceding checkpoint instead of moving entire files through the WebView.
use super::{err, picker, Result};
use ring::digest::{Context, SHA256};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{BufRead, BufReader, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::SystemTime,
};

const PAGE: usize = 500;
const SEGMENT: usize = 8192;

pub(super) struct Log {
    pub name: String,
    pub path: PathBuf,
    pub size: u64,
    pub indexed: AtomicU64,
    modified: SystemTime,
    index: Mutex<Option<Arc<Index>>>,
}
pub(super) struct Index {
    offsets: Vec<u64>,
    pub lines: usize,
    pub digest: String,
}
impl Log {
    pub fn new(name: String, path: PathBuf) -> Result<Self> {
        let meta = path.metadata().map_err(err)?;
        Ok(Self {
            name,
            path,
            size: meta.len(),
            indexed: AtomicU64::new(0),
            modified: meta.modified().map_err(err)?,
            index: Mutex::default(),
        })
    }
    pub fn check(&self, root: &Path) -> Result<()> {
        picker::validate(root, &self.path)?;
        let meta = self.path.metadata().map_err(err)?;
        if self.size != meta.len() || self.modified != meta.modified().map_err(err)? {
            return Err("日志已变动，请重新打开或清除缓存后刷新".into());
        }
        Ok(())
    }
    fn open(&self, root: &Path) -> Result<BufReader<File>> {
        self.check(root)?;
        let file = File::open(&self.path).map_err(err)?;
        Ok(BufReader::with_capacity(256 * 1024, file))
    }
    pub fn index(&self, root: &Path, cancel: &AtomicBool) -> Result<Arc<Index>> {
        self.check(root)?;
        let mut slot = self.index.lock().map_err(err)?;
        if let Some(index) = slot.as_ref() {
            return Ok(index.clone());
        }
        let mut file = self.open(root)?;
        let mut hash = Context::new(&SHA256);
        let mut offsets = vec![0];
        let mut lines = 0;
        let mut pos = 0;
        let mut last = 0;
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err("已停止".into());
            }
            let bytes = file.fill_buf().map_err(err)?;
            let n = bytes.len();
            if n == 0 {
                break;
            }
            hash.update(bytes);
            for (i, _) in bytes.iter().enumerate().filter(|(_, v)| **v == b'\n') {
                lines += 1;
                last = pos + i as u64 + 1;
                if lines % PAGE == 0 && last < self.size {
                    offsets.push(last);
                }
            }
            pos += n as u64;
            self.indexed.store(pos, Ordering::Relaxed);
            file.consume(n);
        }
        if last < pos {
            lines += 1;
        }
        self.check(root)?;
        let index = Arc::new(Index {
            offsets,
            lines,
            digest: super::hex(hash.finish().as_ref()),
        });
        *slot = Some(index.clone());
        Ok(index)
    }

    pub fn page(
        &self,
        root: &Path,
        block: usize,
        only: Option<(usize, usize)>,
        closed: &AtomicBool,
    ) -> Result<Value> {
        let start = block
            .checked_sub(1)
            .and_then(|n| n.checked_mul(PAGE))
            .ok_or("无效页码")?;
        let mut reader = self.open(root)?;
        // The first screen never waits for the full index.
        if block > 1 {
            let index = self.index(root, closed)?;
            let pos = *index.offsets.get(block - 1).ok_or("日志页不存在")?;
            reader.seek(SeekFrom::Start(pos)).map_err(err)?;
        }
        let mut rows = Vec::new();
        let mut buf = Vec::new();
        for i in 1..=PAGE {
            buf.clear();
            if reader.read_until(b'\n', &mut buf).map_err(err)? == 0 {
                break;
            }
            let number = start + i;
            if only.is_some_and(|(n, _)| n != number) {
                continue;
            }
            let text = text(&buf, number);
            let segment = only.map_or(0, |(_, s)| s);
            let mut row = json!({"number":number});
            if text.len() > SEGMENT {
                let mut bounds = (0..text.len())
                    .step_by(SEGMENT)
                    .map(|mut p| {
                        while !text.is_char_boundary(p) {
                            p += 1;
                        }
                        p
                    })
                    .collect::<Vec<_>>();
                if bounds.last() != Some(&text.len()) {
                    bounds.push(text.len());
                }
                let range = bounds
                    .get(segment..)
                    .filter(|b| b.len() >= 2)
                    .ok_or("片段不存在")?;
                row["text"] = json!(&text[range[0]..range[1]]);
                row["segment"] = json!({"index":segment,"count":bounds.len()-1});
                if text.len() <= 128 * 1024 && only.is_some() {
                    row["whole"] = json!(text);
                    row["from"] = json!(text[..range[0]].encode_utf16().count());
                }
            } else {
                row["text"] = json!(text);
            }
            if only.is_some() {
                return Ok(row);
            }
            rows.push(row);
        }
        if only.is_some() {
            return Err("日志行不存在".into());
        }
        Ok(json!({"block":block,"lines":rows}))
    }
    pub fn rows(
        &self,
        root: &Path,
        id: usize,
        numbers: &[usize],
        closed: &AtomicBool,
        query: &Value,
        out: &mut Vec<Value>,
    ) -> Result<()> {
        let index = self.index(root, closed)?;
        let mut reader = self.open(root)?;
        let mut buf = Vec::new();
        let mut next = 0;
        for &number in numbers {
            if number == 0 || number > index.lines {
                return Err("日志行号无效".into());
            }
            let page = (number - 1) / PAGE;
            if next <= page * PAGE {
                reader
                    .seek(SeekFrom::Start(index.offsets[page]))
                    .map_err(err)?;
                next = page * PAGE + 1;
            }
            while next < number {
                reader.skip_until(b'\n').map_err(err)?;
                next += 1;
            }
            buf.clear();
            reader.read_until(b'\n', &mut buf).map_err(err)?;
            next += 1;
            let value = text(&buf, number);
            let mut row = if value.len() > SEGMENT {
                super::scan::excerpt(&value, query)?
            } else {
                json!({"text":value})
            };
            row["fileId"] = json!(id);
            row["number"] = json!(number);
            out.push(row);
        }
        Ok(())
    }
}
fn text(bytes: &[u8], number: usize) -> std::borrow::Cow<'_, str> {
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    let bytes = bytes.strip_suffix(b"\r").unwrap_or(bytes);
    String::from_utf8_lossy(if number == 1 {
        bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
    } else {
        bytes
    })
}
