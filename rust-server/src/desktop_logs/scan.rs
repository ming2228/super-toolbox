mod locate;
use locate::{Candidate, Window};
use regex::RegexBuilder;
use serde_json::{json, Value};
use std::{
    cell::Cell,
    fs::File,
    io::{BufRead, BufReader, Read},
    path::PathBuf,
    rc::Rc,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
        Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const PAGE: usize = 500;
const SEGMENT: usize = 8192;
const CHUNK: usize = 1024 * 1024;
const CANCELLED: &str = "日志分析已取消";

struct Input<'a> {
    files: &'a [(usize, PathBuf)],
    index: usize,
    reader: Option<BufReader<File>>,
    number: usize,
}

#[derive(Default)]
struct Block {
    index: usize,
    first: usize,
    bytes: Vec<u8>,
}

impl Input<'_> {
    // Only reading and assigning line numbers is serialized. Blocks end after long lines or at page
    // boundaries to keep memory bounded even on pages with many long lines.
    fn next(&mut self, cancel: &AtomicBool) -> Result<Option<Block>, String> {
        while let Some((_, path)) = self.files.get(self.index) {
            if self.reader.is_none() {
                self.reader = Some(BufReader::with_capacity(
                    128 * 1024,
                    File::open(path).map_err(|e| e.to_string())?,
                ));
                self.number = 0;
            }
            let reader = self.reader.as_mut().unwrap();
            let mut start = 0;
            let mut block = Block {
                index: self.index,
                first: self.number + 1,
                bytes: Vec::new(),
            };
            loop {
                if cancel.load(Relaxed) {
                    return Err(CANCELLED.into());
                }
                let n = reader
                    .by_ref()
                    .take(CHUNK as u64)
                    .read_until(b'\n', &mut block.bytes)
                    .map_err(|e| e.to_string())?;
                if n == 0 {
                    self.index += 1;
                    self.reader = None;
                    break;
                }
                if block.bytes.last() == Some(&b'\n') {
                    self.number += 1;
                    if block.bytes.len() >= CHUNK
                        && (self.number % PAGE == 0 || block.bytes.len() - start > SEGMENT + 1)
                    {
                        break;
                    }
                    start = block.bytes.len();
                }
            }
            if !block.bytes.is_empty() {
                return Ok(Some(block));
            }
        }
        Ok(None)
    }
}

#[derive(Default)]
struct Hits {
    runs: Vec<usize>,
    candidates: Vec<Candidate>,
}

impl Hits {
    fn push(&mut self, start: usize, end: usize) {
        if self.runs.last() == Some(&(start - 1)) {
            *self.runs.last_mut().unwrap() = end;
        } else {
            self.runs.extend([start, end]);
        }
    }
}

fn scan_block(
    block: &Block,
    window: Option<&Window>,
    test: &mut dyn FnMut(&str) -> Result<bool, String>,
    cancel: &AtomicBool,
) -> Result<Hits, String> {
    let mut hits = Hits::default();
    let mut found = false;
    for (offset, raw) in block.bytes.split_inclusive(|&b| b == b'\n').enumerate() {
        if cancel.load(Relaxed) {
            return Err(CANCELLED.into());
        }
        let number = block.first + offset;
        let raw = raw.strip_suffix(b"\n").unwrap_or(raw);
        if (number - 1) % PAGE == 0 {
            found = false;
        }
        if found {
            continue;
        }
        let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
        let raw = if number == 1 {
            raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(raw)
        } else {
            raw
        };
        let line = String::from_utf8_lossy(raw);
        if let Some(window) = window {
            if let Some(candidate) = window.closest(&line, number) {
                found = window.date_only();
                locate::insert(&mut hits.candidates, candidate);
            }
        } else if test(&line)? {
            hits.push(number, number);
        }
    }
    Ok(hits)
}

type Test<'a> = dyn FnMut(&str) -> Result<bool, String> + 'a;

// Each worker owns a runtime for JS patterns, including lookaround and backreferences.
// The user pattern is passed as a value and never evaluated as source code.
fn with_matcher<T>(
    request: &Value,
    work: impl FnOnce(Option<&Window>, &mut Test<'_>) -> Result<T, String>,
) -> Result<T, String> {
    if request["method"] == "locate" {
        return work(Some(&Window::new(request)?), &mut |_| unreachable!());
    }
    let query = &request["query"];
    let text = query["text"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("请输入搜索内容")?;
    let sensitive = query["caseSensitive"] == true;
    if query["regex"] != true {
        let pattern = RegexBuilder::new(&regex::escape(text))
            .case_insensitive(!sensitive)
            .build()
            .map_err(|e| e.to_string())?;
        return work(None, &mut |line| Ok(pattern.is_match(line)));
    }
    with_js(|ctx, refresh| {
        const COMPILE: &str =
            "(source, flags) => { const re = new RegExp(source, flags); return line => re.test(line) }";
        let compile: rquickjs::Function = ctx.eval(COMPILE).map_err(|e| e.to_string())?;
        let test: rquickjs::Function = compile
            .call((text, if sensitive { "u" } else { "iu" }))
            .map_err(|_| "正则表达式无效")?;
        work(None, &mut |line| {
            refresh();
            test.call((line,))
                .map_err(|_| "正则表达式执行超时或资源不足".into())
        })
    })
}

fn with_js<T>(
    work: impl FnOnce(rquickjs::Ctx<'_>, &dyn Fn()) -> Result<T, String>,
) -> Result<T, String> {
    let rt = rquickjs::Runtime::new().map_err(|e| e.to_string())?;
    rt.set_memory_limit(96 * 1024 * 1024);
    let budget = Duration::from_secs(2);
    let deadline = Rc::new(Cell::new(Instant::now() + budget));
    let timer = deadline.clone();
    rt.set_interrupt_handler(Some(Box::new(move || Instant::now() >= timer.get())));
    let ctx = rquickjs::Context::full(&rt).map_err(|e| e.to_string())?;
    ctx.with(|ctx| work(ctx, &|| deadline.set(Instant::now() + budget)))
}

// Offsets in the client are UTF-16 code units. Only return match positions
// within the excerpt so a dense match never creates an unbounded array.
pub(super) fn excerpt(text: &str, query: &Value) -> Result<Value, String> {
    let source = query["text"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("请输入搜索内容")?;
    let sensitive = query["caseSensitive"] == true;
    let positions: Vec<usize> = if query["regex"] == true {
        with_js(|ctx, _| {
            const MATCHES: &str = r#"(line, source, flags) => {
                const positions = [];
                for (const m of line.matchAll(new RegExp(source, flags))) {
                    if (positions.length && m.index >= positions[0] + 172) break;
                    if (m[0].length) positions.push(m.index, m.index + m[0].length);
                }
                return positions;
            }"#;
            let matches: rquickjs::Function = ctx.eval(MATCHES).map_err(|e| e.to_string())?;
            matches
                .call((text, source, if sensitive { "gu" } else { "giu" }))
                .map_err(|_| "正则表达式无效、执行超时或资源不足".into())
        })?
    } else {
        let pattern = RegexBuilder::new(&regex::escape(source))
            .case_insensitive(!sensitive)
            .build()
            .map_err(|e| e.to_string())?;
        let mut positions = Vec::new();
        let (mut byte, mut offset) = (0, 0);
        for m in pattern.find_iter(text) {
            offset += text[byte..m.start()].encode_utf16().count();
            if !positions.is_empty() && offset >= positions[0] + 172 {
                break;
            }
            positions.push(offset);
            offset += m.as_str().encode_utf16().count();
            positions.push(offset);
            byte = m.end();
        }
        positions
    };
    let anchor = positions.first().copied().unwrap_or(0);
    let start = anchor.saturating_sub(48);
    let end = anchor + 172;
    let prefix = usize::from(start > 0);
    let mut units = text.encode_utf16().skip(start);
    let slice: Vec<_> = units.by_ref().take(end - start).collect();
    let mut snippet = String::from_utf16_lossy(&slice);
    if start > 0 {
        snippet.insert(0, '…');
    }
    if units.next().is_some() {
        snippet.push('…');
    }
    let mut ranges: Vec<[usize; 2]> = Vec::new();
    for pair in positions.chunks_exact(2) {
        let from = pair[0] - start + prefix;
        let to = pair[1].min(end) - start + prefix;
        if let Some(last) = ranges.last_mut().filter(|last| last[1] == from) {
            last[1] = to;
        } else {
            ranges.push([from, to]);
        }
    }
    Ok(json!({"text":snippet,"ranges":ranges}))
}

#[derive(Debug)]
pub(super) enum Output {
    Search(Vec<(usize, Vec<usize>)>),
    Locate(Value),
}

pub(super) fn run(
    files: &[(usize, PathBuf)],
    request: &Value,
    cancel: &AtomicBool,
    progress: &AtomicUsize,
) -> Result<Output, String> {
    let mut size = 0u64;
    for (_, path) in files {
        size += path.metadata().map_err(|e| e.to_string())?.len();
    }
    let workers = thread::available_parallelism()
        .map_or(1, usize::from)
        .min(6)
        .min((size as usize).div_ceil(CHUNK).max(files.len()).max(1));
    let input = Mutex::new(Input {
        files,
        index: 0,
        reader: None,
        number: 0,
    });
    let completed = AtomicUsize::new(0);
    let stopped = AtomicBool::new(false);
    let worker = || {
        with_matcher(request, |window, test| {
            let mut results = Vec::new();
            while !stopped.load(Relaxed) {
                let Some(block) = input.lock().map_err(|_| "日志读取失败")?.next(cancel)?
                else {
                    break;
                };
                let hits = scan_block(&block, window, test, cancel)?;
                results.push((block.index, block.first, hits));
                let n = completed.fetch_add(block.bytes.len(), Relaxed) + block.bytes.len();
                progress.fetch_max(
                    (n.saturating_mul(100) / (size as usize).max(1)).min(99),
                    Relaxed,
                );
            }
            Ok(results)
        })
        .inspect_err(|_| stopped.store(true, Relaxed))
    };
    let mut blocks = thread::scope(|scope| {
        let handles: Vec<_> = (0..workers).map(|_| scope.spawn(worker)).collect();
        let mut blocks = Vec::new();
        for handle in handles {
            blocks.extend(handle.join().map_err(|_| "日志分析失败")??);
        }
        Ok::<_, String>(blocks)
    })?;
    if cancel.load(Relaxed) {
        return Err(CANCELLED.into());
    }
    blocks.sort_unstable_by_key(|(index, first, _)| (*index, *first));
    let mut results: Vec<_> = files.iter().map(|_| Hits::default()).collect();
    for (index, _, hits) in blocks {
        let result = &mut results[index];
        for pair in hits.runs.chunks_exact(2) {
            result.push(pair[0], pair[1]);
        }
        for candidate in hits.candidates {
            locate::insert(&mut result.candidates, candidate);
        }
    }
    let value = if request["method"] == "locate" {
        Output::Locate(locate::rank(files, results))
    } else {
        Output::Search(
            files
                .iter()
                .zip(results)
                .map(|((id, _), hits)| (*id, hits.runs))
                .collect(),
        )
    };
    progress.store(100, Relaxed);
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn execute(texts: &[&str], request: Value) -> Result<Value, String> {
        let dir = tempfile::tempdir().unwrap();
        let files: Vec<_> = texts
            .iter()
            .enumerate()
            .map(|(i, text)| {
                let path = dir.path().join(i.to_string());
                File::create(&path)
                    .unwrap()
                    .write_all(text.as_bytes())
                    .unwrap();
                (i, path)
            })
            .collect();
        let progress = AtomicUsize::new(0);
        let value = run(&files, &request, &AtomicBool::new(false), &progress)?;
        assert_eq!(progress.load(Relaxed), 100);
        Ok(match value {
            Output::Locate(rows) => rows,
            Output::Search(rows) => json!(rows),
        })
    }

    #[test]
    fn merged_runs_and_js_regex() {
        let input = format!(
            "\u{feff}HiHi\r\n{}\n{}HiHi\nHiHi\n",
            "\n".repeat(498),
            "界".repeat(CHUNK / 2)
        );
        let result = execute(
            &[&input, ""],
            json!({"method":"search","query":{"text":r"(?<!x)(hi)\1$","regex":true}}),
        )
        .unwrap();
        assert_eq!(result, json!([[0, [1, 1, 501, 502]], [1, []]]));
        let literal = execute(
            &["\u{feff}A.\r\na.\nab\r\nA."],
            json!({"method":"search","query":{"text":"A.","caseSensitive":true}}),
        )
        .unwrap();
        assert_eq!(literal[0][1], json!([1, 1, 4, 4]));
    }

    #[test]
    fn date_only_deduplicates_pages_across_blocks_and_files() {
        let input = format!(
            "2026/11/24\n2026-11-24\n{}2026-11-24\n2026-11-24\n{}2026-11-24",
            "x".repeat(CHUNK + 1),
            "\n".repeat(496)
        );
        let result = execute(
            &[&input, "2026-11-24"],
            json!({"method":"locate","input":"2026-11-24","rangeMinutes":null}),
        )
        .unwrap();
        assert_eq!(result[1]["fileId"], 1);
        assert_eq!(result.as_array().unwrap().len(), 3);
        assert_eq!(result[0]["number"], 1);
        assert_eq!(result[2]["number"], 501);
        assert_eq!(result[2]["page"], 2);
    }

    #[test]
    fn closest_timestamp_and_inclusive_window() {
        let result=execute(&["2026-11-23 23:55\n2026-11-24 00:05:00.001\n2026-11-24 00:03 2026/11/23T23:59:59,9001\n2026-11-24\n2026-11-24 00:05"],json!({"method":"locate","input":"2026-11-24 00:00"})).unwrap();
        assert_eq!(result.as_array().unwrap().len(), 3);
        assert_eq!(result[0]["distance"], 100);
        assert_eq!(result[0]["timestamp"], "2026/11/23T23:59:59,9001");
        assert_eq!(result[1]["number"], 1);
        assert_eq!(result[2]["number"], 5);
    }

    #[test]
    fn excerpts_use_utf16_clip_and_merge() {
        let line = format!("{}{}{}", "🙂".repeat(5000), "x".repeat(200), "end");
        for regex in [true, false] {
            let out = excerpt(&line, &json!({"text":"X","regex":regex})).unwrap();
            assert_eq!(out["ranges"], json!([[49, 221]]));
            assert_eq!(
                out["text"],
                format!("…{}{}…", "🙂".repeat(24), "x".repeat(172))
            );
        }
        assert_eq!(
            excerpt(&line, &json!({"text":"^","regex":true})).unwrap()["ranges"],
            json!([])
        );
    }

    #[test]
    fn invalid_input_and_cancel() {
        assert!(execute(
            &[],
            json!({"method":"search","query":{"regex":true,"text":"("}})
        )
        .is_err());
        assert!(execute(&[], json!({"method":"locate","input":"2026-02-29"})).is_err());
        assert!(execute(
            &[],
            json!({"method":"locate","input":"2026-02-28 11:00","rangeMinutes":null})
        )
        .is_err());
        assert_eq!(
            run(
                &[],
                &json!({"method":"search","query":{"text":"x"}}),
                &AtomicBool::new(true),
                &AtomicUsize::new(0)
            )
            .unwrap_err(),
            CANCELLED
        );
    }
}
