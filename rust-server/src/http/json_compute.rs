//! Local JSON operations. Keep the byte ranges in sync with client/src/utils/jsonPages.ts.
use super::{batch_access, debug_mcp, error, IntoResponse, Request, Response};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::LazyLock;

const MIB: usize = 1024 * 1024;
const TEXT_LIMIT: usize = 32 * MIB;
const FAILED: &str = "JSON 计算失败";

pub(super) async fn handle(req: Request, desktop: bool) -> Response {
    let local = if desktop {
        debug_mcp::direct(&req, true)
    } else {
        req.headers().get_all("host").iter().count() == 1
            && req.headers().get_all("origin").iter().count() == 1
            && batch_access::direct_web(&req)
    };
    if !local
        || req
            .extensions()
            .get::<crate::accounts::Authenticated>()
            .is_none()
    {
        return error(403, "仅允许本机 JSON 计算").into_response();
    }
    if req.method() != "POST" {
        return error(405, "仅支持 POST").into_response();
    }
    let result = match req.uri().path() {
        "/jsonEditor/compute/index" => index(req).await,
        "/jsonEditor/compute/text" => text(req).await,
        _ => return error(404, "未知 JSON 操作").into_response(),
    };
    let mut response = match result {
        Ok(data) => crate::ok(data),
        Err(msg) => error(400, &msg),
    }
    .into_response();
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}

async fn index(req: Request) -> Result<Value, String> {
    let mut stream = req.into_body().into_data_stream();
    let mut scan = Scanner::default();
    // Only send full batches to the blocking pool. Retain at most three bytes of
    // a UTF-8 scalar across reads, independently of HTTP frame boundaries.
    let mut buffer = Vec::with_capacity(MIB);
    while let Some(frame) = stream.next().await {
        let frame = frame.map_err(|_| "读取 JSON 文件失败")?;
        let mut bytes = frame.as_ref();
        while !bytes.is_empty() {
            let n = bytes.len().min(MIB - buffer.len());
            buffer.extend_from_slice(&bytes[..n]);
            bytes = &bytes[n..];
            if buffer.len() == MIB {
                (scan, buffer) = tokio::task::spawn_blocking(move || {
                    let used = scan.feed(&buffer, false)?;
                    buffer.drain(..used);
                    Ok::<_, String>((scan, buffer))
                })
                .await
                .map_err(|_| FAILED)??;
            }
        }
    }
    tokio::task::spawn_blocking(move || {
        scan.feed(&buffer, true)?;
        Ok(json!(scan.pages.finish(scan.at)))
    })
    .await
    .map_err(|_| FAILED)?
}

pub(crate) fn index_reader(mut reader: impl std::io::Read) -> Result<Value, String> {
    let mut scan = Scanner::default();
    let mut buffer = vec![0; MIB];
    let mut pending = 0;
    loop {
        let n = reader
            .read(&mut buffer[pending..])
            .map_err(|_| "读取 JSON 文件失败")?;
        let end = pending + n;
        let used = scan.feed(&buffer[..end], n == 0)?;
        if n == 0 {
            return Ok(json!(scan.pages.finish(scan.at)));
        }
        buffer.copy_within(used..end, 0);
        pending = end - used;
    }
}

#[derive(Deserialize)]
struct Input {
    op: String,
    text: String,
    space: Option<usize>,
    query: Option<String>,
}

async fn text(req: Request) -> Result<Value, String> {
    let body = axum::body::to_bytes(req.into_body(), TEXT_LIMIT)
        .await
        .map_err(|_| "无法读取 JSON 文本或请求超过 32 MiB")?;
    tokio::task::spawn_blocking(move || {
        let input = serde_json::from_slice(&body).map_err(|_| "JSON 计算参数错误")?;
        compute(input)
    })
    .await
    .map_err(|_| FAILED)?
}

fn compute(input: Input) -> Result<Value, String> {
    let mut scan = Scanner::default();
    match input.op.as_str() {
        "search" => {
            let q = input.query.ok_or("缺少搜索内容")?;
            let offset = input
                .text
                .find(&q)
                .map_or(-1, |i| input.text[..i].encode_utf16().count() as i64);
            return Ok(json!({"offset":offset}));
        }
        "validate" => (),
        "format" => {
            scan.format = Some(Formatter {
                space: input.space.unwrap_or(2).min(10),
                ..Default::default()
            })
        }
        _ => return Err("未知 JSON 操作".into()),
    }
    scan.feed(input.text.as_bytes(), true)?;
    let mut result = json!({});
    if let Some(format) = scan.format {
        result["text"] = Value::String(String::from_utf8(format.out).map_err(|_| FAILED)?);
    }
    Ok(result)
}

#[derive(Default)]
struct Formatter {
    space: usize,
    out: Vec<u8>,
    prev: u8,
}

impl Formatter {
    fn write(&mut self, c: u8, depth: usize, quoted: bool) -> Result<(), String> {
        if !quoted && self.space > 0 {
            let close = matches!(c, b']' | b'}');
            let open = matches!(self.prev, b'[' | b'{');
            if (open != close) || self.prev == b',' {
                let indent = (depth - usize::from(close)) * self.space;
                if self.out.len() + indent + 1 > TEXT_LIMIT {
                    return Err("格式化结果超过 32 MiB".into());
                }
                self.out.push(b'\n');
                self.out.resize(self.out.len() + indent, b' ');
            } else if self.prev == b':' {
                self.out.push(b' ');
            }
        }
        if self.out.len() >= TEXT_LIMIT {
            return Err("格式化结果超过 32 MiB".into());
        }
        self.out.push(c);
        self.prev = c;
        Ok(())
    }
}

#[derive(Default, Serialize)]
struct PageIndex {
    array: bool,
    object: bool,
    ranges: Vec<[usize; 2]>,
    metrics: Vec<[usize; 2]>,
}

#[derive(Default)]
struct Pages {
    root: u8,
    start: usize,
    last_comma: Option<usize>,
    count: usize,
    lines: usize,
    member_breaks: usize,
    metrics: Vec<[usize; 2]>,
    oversized: bool,
    ranges: Vec<[usize; 2]>,
    raw_start: usize,
    raw: Vec<[usize; 2]>,
}

impl Pages {
    fn split(&mut self, at: usize) {
        self.ranges.push([self.start, at]);
        self.metrics.push([self.count, self.lines]);
        self.lines = 0;
        self.start = at + 1;
        self.last_comma = None;
        self.count = 0;
    }
    fn separator(&mut self, at: usize, end: bool, empty: bool) {
        if at - self.start > MIB {
            if let Some(comma) = self.last_comma {
                self.split(comma);
            }
        }
        self.oversized |= at - self.start > MIB || empty;
        self.count += 1;
        // Commit only after the possible split at the preceding comma.
        self.lines += 1 + std::mem::take(&mut self.member_breaks);
        if end || (self.count >= 1000 && at - self.start >= 64 * 1024) {
            self.split(at);
        } else {
            self.last_comma = Some(at);
        }
    }
    fn finish(mut self, at: usize) -> PageIndex {
        if self.oversized || self.ranges.is_empty() {
            self.raw.push([self.raw_start, at]);
            PageIndex {
                ranges: self.raw,
                ..Default::default()
            }
        } else {
            PageIndex {
                array: self.root == b'[',
                object: self.root == b'{',
                ranges: self.ranges,
                metrics: self.metrics,
            }
        }
    }
}

// The input is already validated. Skip eight bytes at a time until a
// quote or escape. A borrow can mark a later byte, never an earlier one.
#[inline]
fn after_quote(mut bytes: &[u8]) -> Option<&[u8]> {
    const ONES: u64 = 0x0101010101010101;
    const HIGH: u64 = ONES * 0x80;
    loop {
        if let Some(word) = bytes.first_chunk::<8>() {
            let w = u64::from_le_bytes(*word);
            let q = w ^ (ONES * b'"' as u64);
            let e = w ^ (ONES * b'\\' as u64);
            let flags = ((q.wrapping_sub(ONES) & !q) | (e.wrapping_sub(ONES) & !e)) & HIGH;
            bytes = &bytes[(flags.trailing_zeros() / 8) as usize..];
            if flags == 0 {
                continue;
            }
        }
        match bytes.first()? {
            b'"' => return Some(&bytes[1..]),
            b'\\' => bytes = bytes.get(2..)?,
            _ => bytes = &bytes[1..],
        }
    }
}

// The preflight engine has already validated the source, and projection emits
// complete JSON members. Count only structural punctuation outside strings while
// each result is still hot. A member excludes its root separator (and for an
// object includes its quoted key). Return None to use full raw-page scanning.
pub(crate) fn projected_breaks(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() || bytes.len() > MIB {
        return None;
    }
    let mut stack = [0u8; 128];
    let mut depth = 0;
    let mut empty = true;
    let mut breaks = 0;
    let mut input = bytes;
    while let Some((&c, rest)) = input.split_first() {
        input = rest;
        match c {
            b'"' => input = after_quote(input)?,
            b'[' | b'{' => {
                *stack.get_mut(depth)? = c + 2;
                depth += 1;
                empty = true;
                continue;
            }
            b']' | b'}' => {
                if depth == 0 || stack[depth - 1] != c {
                    return None;
                }
                depth -= 1;
                if !empty {
                    breaks += 2;
                }
            }
            b',' if depth == 0 => return None,
            b',' => breaks += 1,
            b' ' | b'\t' | b'\n' | b'\r' => continue,
            _ => {}
        }
        empty = false;
    }
    (depth == 0 && !empty).then_some(breaks)
}

// Reuse Scanner's split policy. Member lengths include the preceding '[' /
// '{' or comma. Their prefix sum points at the *next* comma or root close.
// Keep both split policies when there are enough rows to exhaust the fine
// page budget. This permits single-pass ordered output without row metadata.
pub(crate) struct ProjectedIndex {
    fine: Option<Pages>,
    coarse: Option<Pages>,
    at: usize,
    remaining: usize,
}

impl ProjectedIndex {
    const MAX_PAGES: usize = 16_384;

    pub(crate) fn new(root: u8, count: usize) -> Self {
        let pages = || Pages {
            root,
            start: 1,
            ..Pages::default()
        };
        Self {
            fine: (count != 0).then(pages),
            coarse: (count > Self::MAX_PAGES).then(pages),
            remaining: count,
            at: 0,
        }
    }

    pub(crate) fn push(&mut self, bytes: u32, breaks: u32) {
        const TARGET: usize = 128 << 10;
        const ROWS: usize = 192;
        self.remaining -= 1;
        let next = self.at + bytes as usize;
        for (compact, candidate) in [(true, &mut self.fine), (false, &mut self.coarse)] {
            let Some(pages) = candidate else { continue };
            if compact && pages.count > 0 && next - pages.start > TARGET {
                pages.split(self.at);
            }
            pages.member_breaks = breaks as usize;
            pages.separator(
                next,
                self.remaining == 0 || (compact && pages.count + 1 == ROWS),
                false,
            );
            if pages.oversized || pages.ranges.len() > Self::MAX_PAGES {
                *candidate = None;
            }
        }
        self.at = next;
    }

    // A single-pass selection knows its last row only after validation.
    pub(crate) fn finish_stream(mut self) -> Option<Value> {
        if self.at == 0 {
            return None;
        }
        for pages in [&mut self.fine, &mut self.coarse].into_iter().flatten() {
            if pages.count != 0 {
                pages.split(self.at)
            }
        }
        self.fine = self.fine.filter(|p| p.ranges.len() <= Self::MAX_PAGES);
        self.coarse = self.coarse.filter(|p| p.ranges.len() <= Self::MAX_PAGES);
        self.remaining = 0;
        self.finish()
    }

    pub(crate) fn finish(self) -> Option<Value> {
        debug_assert_eq!(self.remaining, 0);
        let pages = self.fine.or(self.coarse)?;
        Some(json!(pages.finish(self.at + 1)))
    }
}

#[cfg(test)]
fn projected_index(root: u8, members: impl ExactSizeIterator<Item = (u32, u32)>) -> Option<Value> {
    let mut index = ProjectedIndex::new(root, members.len());
    for (bytes, breaks) in members {
        index.push(bytes, breaks);
    }
    index.finish()
}

#[derive(Default, PartialEq, Eq)]
enum Expect {
    #[default]
    Value,
    Key,
    Colon,
    Separator,
    End,
}

#[derive(Default)]
struct Scanner {
    at: usize,
    stack: Vec<u8>,
    expect: Expect,
    empty: bool,
    quoted: bool,
    escape: bool,
    hex: u8,
    token: Vec<u8>,
    pages: Pages,
    format: Option<Formatter>,
}

fn invalid(at: usize) -> String {
    format!("JSON 格式错误，字节位置 {at}")
}

impl Scanner {
    fn feed(&mut self, bytes: &[u8], last: bool) -> Result<usize, String> {
        let used = match std::str::from_utf8(bytes) {
            Ok(_) => bytes.len(),
            Err(e) if !last && e.error_len().is_none() => e.valid_up_to(),
            Err(e) => {
                return Err(format!(
                    "UTF-8 编码错误，字节位置 {}",
                    self.at + e.valid_up_to()
                ))
            }
        };
        let skip = if self.at == 0 && bytes.starts_with(b"\xef\xbb\xbf") {
            3
        } else {
            0
        };
        if skip > 0 {
            self.pages.raw_start = skip;
            self.at = skip;
        }
        for &c in &bytes[skip..used] {
            if self.at - self.pages.raw_start >= MIB - 3 && c & 192 != 128 {
                self.pages.raw.push([self.pages.raw_start, self.at]);
                self.pages.raw_start = self.at;
            }
            let quoted = self.quoted;
            let depth = self.stack.len();
            self.read(c)?;
            if quoted || !space(c) {
                if let Some(fmt) = &mut self.format {
                    fmt.write(c, depth, quoted)?;
                }
            }
            self.at += 1;
        }
        if last {
            self.finish_token()?;
            if self.quoted || !self.stack.is_empty() || self.expect != Expect::End {
                return Err(invalid(self.at));
            }
        }
        Ok(used)
    }

    fn complete(&mut self) {
        self.expect = if self.stack.is_empty() {
            Expect::End
        } else {
            Expect::Separator
        };
        self.empty = false;
    }

    fn finish_token(&mut self) -> Result<(), String> {
        static TOKEN: LazyLock<regex::bytes::Regex> = LazyLock::new(|| {
            regex::bytes::Regex::new(
                r"^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$",
            )
            .unwrap()
        });
        if !self.token.is_empty() {
            if !TOKEN.is_match(&self.token) {
                return Err(invalid(self.at));
            }
            self.token.clear();
            self.complete();
        }
        Ok(())
    }

    fn read(&mut self, c: u8) -> Result<(), String> {
        use Expect::*;
        let at = self.at;
        if self.quoted {
            if self.hex > 0 {
                if !c.is_ascii_hexdigit() {
                    return Err(invalid(at));
                }
                self.hex -= 1;
            } else if self.escape {
                if c == b'u' {
                    self.hex = 4;
                } else if !b"\"\\/bfnrt".contains(&c) {
                    return Err(invalid(at));
                }
                self.escape = false;
            } else if c == b'\\' {
                self.escape = true;
            } else if c == b'"' {
                self.quoted = false;
                if self.expect == Key {
                    self.expect = Colon;
                } else {
                    self.complete();
                }
            } else if c < 32 {
                return Err(invalid(at));
            }
            return Ok(());
        }
        if !self.token.is_empty() {
            if !space(c) && !matches!(c, b',' | b']' | b'}') {
                if self.token.len() > MIB {
                    return Err(invalid(at));
                }
                self.token.push(c);
                return Ok(());
            }
            self.finish_token()?;
        }
        if space(c) {
            return Ok(());
        }
        if self.pages.root == 0 {
            self.pages.root = c;
            self.pages.start = at + 1;
        }
        match c {
            b',' | b']' | b'}' => {
                let parent = *self.stack.last().ok_or_else(|| invalid(at))?;
                let end = c != b',';
                if (self.expect != Separator && !(self.empty && end)) || (end && c != parent + 2) {
                    return Err(invalid(at));
                }
                if self.stack.len() == 1 {
                    self.pages.separator(at, end, self.empty);
                } else if !self.empty {
                    // Nested containers add breaks after opening and before
                    // closing. Empty containers stay on the same line.
                    self.pages.member_breaks += if end { 2 } else { 1 };
                }
                if end {
                    self.stack.pop();
                    self.complete();
                } else {
                    self.expect = if parent == b'{' { Key } else { Value };
                    self.empty = false;
                }
            }
            b':' if self.expect == Colon => self.expect = Value,
            b'"' if matches!(self.expect, Key | Value) => {
                self.quoted = true;
                self.empty = false;
            }
            _ if self.expect != Value => return Err(invalid(at)),
            b'[' | b'{' => {
                self.stack.push(c);
                self.pages.oversized |= self.stack.len() > 1000;
                self.expect = if c == b'{' { Key } else { Value };
                self.empty = true;
            }
            _ => self.token.push(c),
        }
        Ok(())
    }
}

pub(crate) fn chunk_metrics(text: &str, array: bool) -> Result<[usize; 2], String> {
    let mut scan = Scanner::default();
    scan.feed(if array { b"[" } else { b"{" }, false)?;
    scan.feed(text.as_bytes(), false)?;
    scan.feed(if array { b"]" } else { b"}" }, true)?;
    // Stored pages may be up to 8 MiB, larger than the current split threshold.
    Ok(scan
        .pages
        .metrics
        .iter()
        .fold([0, 0], |[n, lines], m| [n + m[0], lines + m[1]]))
}

fn space(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\n' | b'\r')
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, Bytes};
    use futures_util::stream;

    fn operation(op: &str, text: &str, space: usize) -> Value {
        compute(Input {
            op: op.into(),
            text: text.into(),
            query: Some("Ab".into()),
            space: Some(space),
        })
        .unwrap()
    }

    #[test]
    fn compact_index_caps_page_count_without_rereading_members() {
        // Each member fills a compact page. The legacy grouping fits within budget.
        let index = projected_index(b'[', std::iter::repeat_n((128 * 1024, 0), 16_385)).unwrap();
        assert_eq!(index["ranges"].as_array().unwrap().len(), 2049);
        assert_eq!(index["metrics"][0], json!([8, 8]));
    }

    #[test]
    fn compact_index_bounds_bytes_and_count_without_splitting_a_large_member() {
        let index = projected_index(b'[', std::iter::repeat_n((2, 0), 193)).unwrap();
        assert_eq!(index["metrics"], json!([[192, 192], [1, 1]]));
        let index = projected_index(b'[', [(2, 0), (200_000, 2), (2, 0)].into_iter()).unwrap();
        assert_eq!(
            index["ranges"],
            json!([[1, 2], [3, 200002], [200003, 200004]])
        );
        assert_eq!(index["metrics"], json!([[1, 1], [1, 3], [1, 1]]));
    }

    #[test]
    fn lexical_format_and_utf16_search() {
        let raw = r#"{"v":[12345678901234567890,-0.0100E+400,"\u003a\" \\ ,",{},[]],"v":true}"#;
        let pretty = operation("format", raw, 2);
        assert_eq!(
            pretty["text"],
            r#"{
  "v": [
    12345678901234567890,
    -0.0100E+400,
    "\u003a\" \\ ,",
    {},
    []
  ],
  "v": true
}"#
        );
        assert_eq!(
            operation("format", pretty["text"].as_str().unwrap(), 0)["text"],
            raw
        );
        assert_eq!(operation("search", "🍊ab中AbAb", 0)["offset"], 5);
        assert_eq!(operation("search", "ab", 0)["offset"], -1);
        assert_eq!(operation("validate", "1e1000", 0), json!({}));
    }

    #[test]
    fn reject_incomplete_and_invalid_json() {
        for bad in [
            "",
            "[1,]",
            "{,}",
            "[1 2]",
            "[}",
            r#"{"x"}"#,
            r#"{"x":}"#,
            r#"{"x":1,}"#,
            r#"["\z"]"#,
            r#"["\u123"]"#,
            "[\"x\n\"]",
            "null true",
            "[01]",
            "[1e]",
            "NaN",
            "[false",
            "\"",
        ] {
            assert!(
                Scanner::default().feed(bad.as_bytes(), true).is_err(),
                "{bad}"
            );
        }
        assert!(Scanner::default().feed(b"\"\xf0\"", true).is_err());
        assert!(Scanner::default().feed(b"\"\xf0", true).is_err());
    }

    #[test]
    fn pages_match_blob_slices() {
        let row = r#"{"a":[true,false,null,"中🍊\\\"",123456789012345678901234567890123456789]}"#;
        let source = format!("\u{feff}[{}]", vec![row; 1001].join(","));
        let mut scan = Scanner::default();
        scan.feed(source.as_bytes(), true).unwrap();
        let pages = scan.pages.finish(scan.at);
        let comma = 4 + (row.len() + 1) * 1000 - 1;
        assert!(pages.array);
        assert_eq!(pages.metrics, [[1000, 9000], [1, 9]]);
        assert_eq!(pages.ranges, [[4, comma], [comma + 1, source.len() - 1]]);
        let mut scan = Scanner::default();
        let source = format!(
            r#"{{"a":"{}","b":["{}",{{}},[]]}}"#,
            "a".repeat(MIB / 2),
            "b".repeat(MIB / 2)
        );
        scan.feed(source.as_bytes(), true).unwrap();
        let pages = scan.pages.finish(scan.at);
        assert!(pages.object);
        assert_eq!(pages.ranges.len(), 2);
        assert_eq!(pages.metrics, [[1, 1], [1, 5]]);
        assert_eq!(
            chunk_metrics(&source[1..source.len() - 1], false).unwrap(),
            [2, 6]
        );
    }

    #[tokio::test]
    async fn stream_raw_fallback_across_utf8_boundary() {
        let mut data = format!("[\"{}🍊\"]", "x".repeat(MIB - 4));
        for size in [MIB - 2, MIB, MIB + 1] {
            let bytes = Bytes::copy_from_slice(data.as_bytes());
            let frames = [bytes.slice(..size), bytes.slice(size..)].map(Ok::<_, std::io::Error>);
            let req = Request::new(Body::from_stream(stream::iter(frames)));
            assert_eq!(
                index(req).await.unwrap(),
                json!({"array":false,"object":false,"ranges":[[0,MIB-3],[MIB-3,data.len()]],"metrics":[]})
            );
        }
        data.truncate(MIB - 2);
        assert!(index(Request::new(Body::from(data))).await.is_err());
    }

    #[tokio::test]
    async fn only_authenticated_local_requests() {
        use axum::extract::ConnectInfo;
        use std::net::SocketAddr;
        for (desktop, login, ip, expected) in [
            (true, true, "127.0.0.1:1234", 200),
            (false, true, "127.0.0.1:1234", 200),
            (false, false, "127.0.0.1:1234", 403),
            (false, true, "192.0.2.1:1234", 403),
            (true, true, "192.0.2.1:1234", 403),
        ] {
            let mut req = Request::post("/jsonEditor/compute/text")
                .extension(ConnectInfo(ip.parse::<SocketAddr>().unwrap()))
                .header("origin", "http://localhost")
                .header("host", "127.0.0.1:1234")
                .body(Body::from(r#"{"op":"validate","text":"[1]"}"#))
                .unwrap();
            if login {
                req.extensions_mut().insert(crate::accounts::Authenticated);
            }
            let res = handle(req, desktop).await;
            let bytes = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&bytes).unwrap()["code"],
                expected
            );
        }
    }

    #[tokio::test]
    async fn stream_over_200_mib() {
        let frames = stream::iter(
            std::iter::once(Bytes::from_static(b"\""))
                .chain(std::iter::repeat_n(Bytes::from(vec![b'x'; MIB]), 201))
                .chain(std::iter::once(Bytes::from_static(b"\"")))
                .map(Ok::<_, std::io::Error>),
        );
        let result = index(Request::new(Body::from_stream(frames)))
            .await
            .unwrap();
        assert_eq!(result["array"], false);
        let ranges = result["ranges"].as_array().unwrap();
        assert_eq!(ranges.len(), 202);
        assert_eq!(ranges.last().unwrap()[1], 201 * MIB + 2);
    }
}
