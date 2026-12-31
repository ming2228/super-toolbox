//! One anonymous result file. The storage snapshot is always read in physical
//! order, including when the sort permutation is completely random.
use super::{Failure, BAD_SOURCE};
use crate::http::ProjectedIndex;
use json_preflight::{Ids, Spans, TransformPlan};
use std::io::{self, BufWriter, Read, Write};
use tempfile::SpooledData;

const TOO_LARGE: Failure = (413, "JSON 结果必须小于 4 GiB");
const IO: Failure = (507, "无法读写 JSON 临时文件，请检查磁盘空间和权限");
const SKIPPED: u32 = u32::MAX;
const LIMIT: u64 = u32::MAX as u64;

#[derive(Clone, Copy, Default)]
struct Slot {
    bytes: u32,
    offset: u32,
}

// Each output rank is filled once before the final sequential read. Most
// pages share a single line count. A long row only widens its own block.
const BLOCK: usize = 256;
enum Block<T> {
    Empty,
    Uniform(u32),
    Narrow(Box<[T; BLOCK]>),
    Wide(Box<[u32; BLOCK]>),
}
pub(super) struct Counts<T>(Vec<Block<T>>);
impl<T: Copy + Into<u32> + TryFrom<u32>> Counts<T> {
    fn new(n: usize) -> Self {
        Self((0..n.div_ceil(BLOCK)).map(|_| Block::Empty).collect())
    }
    fn set(&mut self, rank: usize, n: u32) {
        let block = &mut self.0[rank / BLOCK];
        let i = rank % BLOCK;
        match block {
            Block::Empty => *block = Block::Uniform(n),
            Block::Uniform(old) if *old == n => {}
            Block::Uniform(old) => {
                if let (Ok(base), Ok(v)) = (T::try_from(*old), T::try_from(n)) {
                    let mut values = Box::new([base; BLOCK]);
                    values[i] = v;
                    *block = Block::Narrow(values);
                } else {
                    let mut values = Box::new([*old; BLOCK]);
                    values[i] = n;
                    *block = Block::Wide(values);
                }
            }
            Block::Narrow(values) => {
                if let Ok(v) = T::try_from(n) {
                    values[i] = v;
                } else {
                    let mut wide = Box::new(values.map(Into::into));
                    wide[i] = n;
                    *block = Block::Wide(wide);
                }
            }
            Block::Wide(values) => values[i] = n,
        }
    }
    fn get(&self, rank: usize) -> u32 {
        match &self.0[rank / BLOCK] {
            Block::Empty => unreachable!("incomplete result"),
            Block::Uniform(v) => *v,
            Block::Narrow(values) => values[rank % BLOCK].into(),
            Block::Wide(values) => values[rank % BLOCK],
        }
    }
}

pub(super) type LineCache = std::sync::OnceLock<Counts<u8>>;

// Keep the pages in physical order. Only the small offset table is sorted.
// Merge contiguous runs so unsorted results use sequential file reads.
pub(crate) struct Output {
    file: SpooledData,
    runs: Vec<Slot>,
    next: usize,
    consumed: u32,
    index: Option<serde_json::Value>,
    pub(crate) inline: Vec<[u32; 2]>,
    pub(crate) patches: Vec<(u32, String)>,
}
impl Output {
    pub(crate) fn projected(&self) -> bool {
        self.index.is_some()
    }
    pub(crate) fn index(&mut self) -> Result<serde_json::Value, String> {
        self.rewind();
        if let Some(index) = self.index.take() {
            return Ok(index);
        }
        let index = crate::http::index_reader(&mut *self);
        self.rewind();
        index
    }
    fn rewind(&mut self) {
        self.next = 0;
        self.consumed = 0;
    }
}
impl Read for Output {
    fn read(&mut self, mut buf: &mut [u8]) -> io::Result<usize> {
        let size = buf.len();
        while !buf.is_empty() {
            let Some(slot) = self.runs.get(self.next) else {
                break;
            };
            let count = buf.len().min((slot.bytes - self.consumed) as usize);
            let offset = u64::from(slot.offset) + u64::from(self.consumed);
            let (target, rest) = buf.split_at_mut(count);
            match &mut self.file {
                SpooledData::InMemory(cursor) => {
                    let start = offset as usize;
                    target.copy_from_slice(&cursor.get_ref()[start..start + count]);
                }
                #[cfg(unix)]
                SpooledData::OnDisk(file) => {
                    use std::os::unix::fs::FileExt;
                    file.read_exact_at(target, offset)?;
                }
                #[cfg(not(unix))]
                SpooledData::OnDisk(file) => {
                    use std::io::Seek;
                    file.seek(io::SeekFrom::Start(offset))?;
                    file.read_exact(target)?;
                }
            }
            self.consumed += count as u32;
            if self.consumed == slot.bytes {
                self.next += 1;
                self.consumed = 0;
            }
            buf = rest;
        }
        Ok(size - buf.len())
    }
}

#[cfg(test)]
fn project(
    plan: Option<&TransformPlan>,
    spans: &[[u32; 3]],
    ids: &[u32],
    parts: usize,
    read: &mut impl FnMut(usize) -> Result<Vec<u8>, Failure>,
    open: &str,
    close: &str,
) -> Result<Option<(Output, u64)>, Failure> {
    project_replay(
        plan,
        &spans.iter().copied().collect(),
        &ids.iter().copied().collect(),
        parts,
        read,
        (open, close),
        Replay::Off,
        None,
    )
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Replay {
    Off,
    Sparse,
    Inline,
}

// Sparse exceptions travel in the envelope as raw tokens. The client
// substitutes only these null placeholders before publishing the result.
pub(super) fn project_replay(
    plan: Option<&TransformPlan>,
    spans: &Spans,
    ids: &Ids,
    parts: usize,
    read: &mut impl FnMut(usize) -> Result<Vec<u8>, Failure>,
    (open, close): (&str, &str),
    replay: Replay,
    cache: Option<&LineCache>,
) -> Result<Option<(Output, u64)>, Failure> {
    let mut failed = Vec::new();
    let mut inline = Vec::<[u32; 2]>::new();
    let mut replay_bytes = 0;
    if !matches!((open, close), ("[", "]") | ("{", "}")) {
        return Ok(None);
    }
    // An increasing selection (including a bitmap with skipped rows) is
    // already in file order. Stream its page metrics and exception offsets;
    // no per-source-row slot, line-count array, or second traversal is needed.
    let ordered = ids.is_sorted();
    let mut selected = ids.iter().peekable();
    let mut positions = Vec::new();
    if !ordered {
        positions.resize(spans.len(), SKIPPED);
        for (rank, id) in ids.iter().enumerate() {
            let position = positions.get_mut(id as usize).ok_or(BAD_SOURCE)?;
            if *position != SKIPPED {
                return Err(BAD_SOURCE);
            }
            *position = u32::try_from(rank).map_err(|_| TOO_LARGE)?;
        }
    }
    let mut file = BufWriter::with_capacity(256 << 10, tempfile::spooled_tempfile(256 << 10));
    let mut row = Vec::new();
    // Cached counts belong to one authorized revision and exact permutation.
    // Never apply them to transformed members, even for the same selection.
    let cache = cache.filter(|_| !ordered && plan.is_none());
    let cached = cache.and_then(LineCache::get);
    let mut breaks = (!ordered && cached.is_none()).then(|| Counts::<u8>::new(ids.len()));
    let mut lengths = (!ordered && plan.is_some()).then(|| Counts::<u16>::new(ids.len()));
    let mut heads = Vec::<u32>::new();
    let mut metrics = Some(ProjectedIndex::new(open.as_bytes()[0], ids.len()));
    let mut patches = Vec::new();
    let mut total = 0u64;
    if ids.is_empty() {
        file.write_all(open.as_bytes()).map_err(|_| IO)?;
        total = 1;
    }
    let mut base = open.len();
    let mut i = 0;
    let mut remaining = ids.len();
    // A permutation can interleave adjacent pages. Join nearby runs before
    // spooling, keeping the original page buffers and no second data copy.
    // Monotone selections already coalesce across all page boundaries.
    let grouped = !ordered
        && spans
            .get(spans.len().saturating_sub(1))
            .is_some_and(|span| span[2] > 256 << 10);
    let mut pages = Vec::new();
    let mut part = 0;
    while part < parts && remaining != 0 {
        pages.clear();
        let mut end = base;
        loop {
            let page = read(part)?;
            let start = if pages.is_empty() { base } else { end + 1 };
            end = start + page.len();
            pages.push((start, page));
            part += 1;
            if !grouped || part == parts || pages.len() == 16 || end - base >= 2 << 20 {
                break;
            }
        }
        let mut current = 0;
        // Visit the head of each run in source order and follow ids until
        // the next rank leaves this window.
        let start_row = i;
        while !ordered && spans.get(i).is_some_and(|span| (span[0] as usize) < end) {
            i += 1;
        }
        let page_rows = start_row..i;
        let on_page = |id: &u32| page_rows.contains(&(*id as usize));
        // Collect run heads before overwriting ranks with spool offsets.
        // Only this bounded page group needs scratch space.
        heads.clear();
        if !ordered {
            for &rank in &positions[page_rows.clone()] {
                if rank != SKIPPED
                    && (rank == 0 || !ids.get(rank as usize - 1).as_ref().is_some_and(on_page))
                {
                    heads.push(rank);
                }
            }
        }
        let mut heads_iter = heads.iter().map(|&rank| rank as usize);
        let mut following = None;
        loop {
            let (index, rank, span) = if ordered {
                // Only decode selected spans. A sparse selection can skip an
                // entire page while retaining the next id for the next read.
                let Some(&id) = selected.peek() else { break };
                let index = id as usize;
                let span = spans.get(index).ok_or(BAD_SOURCE)?;
                if span[0] as usize >= end {
                    break;
                }
                if index < i {
                    return Err(BAD_SOURCE);
                }
                i = index + 1;
                selected.next();
                (index, ids.len() - remaining, span)
            } else {
                let Some(rank) = following.take().or_else(|| heads_iter.next()) else {
                    break;
                };
                let index = ids.get(rank).ok_or(BAD_SOURCE)? as usize;
                following = ids
                    .get(rank + 1)
                    .as_ref()
                    .is_some_and(on_page)
                    .then_some(rank + 1);
                (index, rank, spans.get(index).ok_or(BAD_SOURCE)?)
            };
            remaining -= 1;
            let [start, value, stop] = span.map(|v| v as usize);
            if stop <= start || value < start || value >= stop {
                return Err(BAD_SOURCE);
            }
            if pages.len() > 1 {
                let (from, bytes) = &pages[current];
                if start < *from || start >= *from + bytes.len() {
                    current = pages
                        .partition_point(|(from, _)| *from <= start)
                        .saturating_sub(1);
                }
            }
            let (from, page) = &pages[current];
            if start < *from || stop > *from + page.len() {
                return Ok(None);
            }
            let member = &page[start - *from..stop - *from];
            row.clear();
            row.push(if rank == 0 { open.as_bytes()[0] } else { b',' });
            let before = inline.len();
            if let Some(plan) = plan {
                if !plan.apply(member, index, spans.len(), &mut row) {
                    let prefix = value - start;
                    let (key, raw) = super::split_member(member, prefix, open == "{")?;
                    row.extend_from_slice(&member[..prefix]);
                    if replay == Replay::Inline {
                        // Keep replay inputs in the same sorted byte stream.
                        // Store only compact offsets, never the whole exception set.
                        if member.len() + 32 > 1 << 20 {
                            return Ok(None);
                        }
                        write!(&mut row, "[{index},{key},{raw}]").map_err(|_| IO)?;
                        inline.push([rank as u32, prefix as u32]);
                    } else {
                        replay_bytes += member.len();
                        if replay == Replay::Off
                            || replay_bytes > 1024 * 1024
                            || failed.len() + patches.len() >= 1024
                        {
                            return Ok(None);
                        }
                        let input = format!("[{index},{key},{raw}]");
                        if ordered {
                            patches.push((
                                u32::try_from(total + 1 + prefix as u64).map_err(|_| TOO_LARGE)?,
                                input,
                            ));
                        } else {
                            failed.push((rank, (prefix as u32, input)));
                        }
                        row.extend_from_slice(b"null");
                    }
                }
            }
            let payload = if plan.is_some() { &row[1..] } else { member };
            let bytes = u32::try_from(payload.len() + 1).map_err(|_| TOO_LARGE)?;
            let offset = total as u32;
            total += u64::from(bytes);
            if total >= LIMIT {
                return Err(TOO_LARGE);
            }
            if !ordered {
                positions[index] = offset;
                if let Some(lengths) = &mut lengths {
                    lengths.set(rank, bytes);
                }
            } else if inline.len() != before {
                let prefix = inline[before][1];
                inline[before] = [offset + 1 + prefix, bytes - 1 - prefix];
            }
            // The client supplies exact line counts for replayed values.
            if let Some(builder) = metrics.as_mut().filter(|_| cached.is_none()) {
                let lines = if inline.len() == before {
                    crate::http::projected_breaks(payload)
                } else {
                    Some(0)
                };
                match lines {
                    Some(n) if ordered => builder.push(bytes, n),
                    Some(n) => breaks.as_mut().unwrap().set(rank, n),
                    None => {
                        metrics = None;
                        breaks = None;
                    }
                }
            }
            file.write_all(&row).map_err(|_| IO)?;
            if plan.is_none() {
                file.write_all(member).map_err(|_| IO)?;
            }
        }
        base = end + 1;
    }
    if remaining != 0 {
        return Err(BAD_SOURCE);
    }
    file.write_all(close.as_bytes()).map_err(|_| IO)?;
    let file = file.into_inner().map_err(|_| IO)?.into_inner();
    if ordered {
        return Ok(Some((
            Output {
                file,
                runs: vec![Slot {
                    offset: 0,
                    bytes: (total + 1) as u32,
                }],
                next: 0,
                consumed: 0,
                index: metrics.and_then(ProjectedIndex::finish),
                inline,
                patches,
            },
            total + 1,
        )));
    }
    drop(pages);
    drop(heads);
    let counts = cached.or(breaks.as_ref());
    patches.reserve(failed.len());
    failed.sort_unstable_by_key(|&(rank, _)| rank);
    let mut failed = failed.into_iter().peekable();
    inline.sort_unstable_by_key(|p| p[0]);
    let mut cursor = 0;
    let mut at = 0;
    let mut runs: Vec<Slot> = Vec::new();
    for (rank, id) in ids.iter().enumerate() {
        let i = id as usize;
        let bytes = if let Some(lengths) = &lengths {
            lengths.get(rank)
        } else {
            let [start, _, end] = spans.get(i).ok_or(BAD_SOURCE)?;
            end - start + 1
        };
        let slot = Slot {
            offset: positions[i],
            bytes,
        };
        if let (Some(builder), Some(counts)) = (&mut metrics, counts) {
            builder.push(bytes, counts.get(rank));
        }
        if let Some((_, (prefix, input))) = failed.next_if(|(r, _)| *r == rank) {
            patches.push((at + 1 + prefix, input));
        }
        if let Some(p) = inline.get_mut(cursor).filter(|p| p[0] as usize == rank) {
            *p = [at + 1 + p[1], slot.bytes - 1 - p[1]];
            cursor += 1;
        }
        at += slot.bytes;
        if let Some(last) = runs
            .last_mut()
            .filter(|r| r.offset + r.bytes == slot.offset)
        {
            last.bytes += slot.bytes;
        } else {
            runs.push(slot);
        }
    }
    if let Some(last) = runs
        .last_mut()
        .filter(|r| r.offset + r.bytes == total as u32)
    {
        last.bytes += 1;
    } else {
        runs.push(Slot {
            offset: total as u32,
            bytes: 1,
        });
    }
    drop(positions);
    drop(lengths);
    if let (Some(cache), Some(counts)) = (cache, breaks) {
        let _ = cache.set(counts);
    }
    let index = metrics.and_then(ProjectedIndex::finish);
    Ok(Some((
        Output {
            file,
            runs,
            next: 0,
            consumed: 0,
            index,
            patches,
            inline,
        },
        total + 1,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn permutation_and_selection() {
        let pages = [b"10,2".as_slice(), b"300".as_slice()];
        let spans = [[1, 1, 3], [4, 4, 5], [6, 6, 9]];
        let plan =
            TransformPlan::compile("javascript", "return {pos:index, n:item}", false).unwrap();
        for (operation, ids, expected) in [
            (None, &[][..], "[]"),
            (None, &[0, 2][..], "[10,300]"),
            (None, &[2, 0, 1][..], "[300,10,2]"),
            (
                Some(&plan),
                &[2, 0][..],
                r#"[{"pos":2,"n":300},{"pos":0,"n":10}]"#,
            ),
        ] {
            let (mut file, len) = project(
                operation,
                &spans,
                ids,
                2,
                &mut |n| Ok(pages[n].to_vec()),
                "[",
                "]",
            )
            .unwrap()
            .unwrap();
            assert_eq!(file.index.is_some(), !ids.is_empty());
            assert_eq!(
                file.index().unwrap(),
                crate::http::index_reader(expected.as_bytes()).unwrap()
            );
            let mut actual = String::new();
            file.read_to_string(&mut actual).unwrap();
            assert_eq!(actual, expected);
            assert_eq!(len, actual.len() as u64);
        }
    }

    #[test]
    fn grouped_permutation_merges_runs_and_preserves_offsets() {
        let pages = [b"0,1,2,3".to_vec(), b"4,5,6,7".to_vec()];
        let spans: Vec<_> = (0..8).map(|i| [1 + 2 * i, 1 + 2 * i, 2 + 2 * i]).collect();
        let ids = [7, 4, 5, 2, 0, 1, 6, 3];
        let (mut output, len) = project(
            None,
            &spans,
            &ids,
            2,
            &mut |i| Ok(pages[i].clone()),
            "[",
            "]",
        )
        .unwrap()
        .unwrap();
        assert!(matches!(output.file, SpooledData::InMemory(_)));
        assert_eq!(output.runs.len(), 5);
        let mut result = vec![0; len as usize];
        for chunk in result.chunks_mut(3) {
            output.read_exact(chunk).unwrap();
        }
        assert_eq!(result, b"[7,4,5,2,0,1,6,3]");
        assert_eq!(
            output.index().unwrap(),
            crate::http::index_reader(result.as_slice()).unwrap()
        );
        let mut replay = Vec::new();
        output.read_to_end(&mut replay).unwrap();
        assert_eq!(result, replay);
    }

    #[test]
    fn sorted_metrics_match_full_scan_across_page_boundaries() {
        let mut page = String::new();
        let mut spans = Vec::new();
        for i in 0..2700 {
            if i > 0 {
                page.push(',');
            }
            let start = 1 + page.len() as u32;
            match i % 4 {
                0 => page.push_str(r#"[ {}, [ ], {"nested":[true, null, 0]} ]"#),
                1 => page.push_str(r#"{"esc":"\\\", ]} [茶","x":{},"s":[[]]}"#),
                2 => page.push_str(&format!(
                    r#""{}""#,
                    "茶".repeat(if i < 1400 { 1600 } else { 240 })
                )),
                _ => page.push_str("false"),
            }
            spans.push([start, start, 1 + page.len() as u32]);
        }
        let ids: Vec<_> = (0..2700).rev().filter(|&i| i % 7 != 2).collect();
        let (mut output, _) = project(
            None,
            &spans,
            &ids,
            1,
            &mut |_| Ok(page.as_bytes().to_vec()),
            "[",
            "]",
        )
        .unwrap()
        .unwrap();
        assert!(output.index.is_some());
        assert!(matches!(output.file, SpooledData::OnDisk(_)));
        assert_eq!(output.runs.len(), 1);
        let index = output.index().unwrap();
        let mut text = String::new();
        output.read_to_string(&mut text).unwrap();
        let ranges = index["ranges"].as_array().unwrap();
        let metrics = index["metrics"].as_array().unwrap();
        assert!(ranges.len() >= 3);
        assert_eq!(ranges.len(), metrics.len());
        let mut pieces = Vec::new();
        for (range, metric) in ranges.iter().zip(metrics) {
            let [start, end] = [0, 1].map(|i| range[i].as_u64().unwrap() as usize);
            let piece = &text[start..end];
            assert!(piece.len() <= 128 * 1024);
            let counts = crate::http::chunk_metrics(piece, true).unwrap();
            assert!(counts[0] <= 192);
            assert_eq!(*metric, serde_json::json!(counts));
            pieces.push(piece);
        }
        assert_eq!(format!("[{}]", pieces.join(",")), text);
    }

    #[test]
    fn oversized_member_uses_utf8_safe_raw_index_and_rewinds() {
        let text = format!(r#""{}""#, "茶".repeat(350000));
        let spans = [[1, 1, 1 + text.len() as u32]];
        let (mut output, _) = project(
            None,
            &spans,
            &[0],
            1,
            &mut |_| Ok(text.as_bytes().to_vec()),
            "[",
            "]",
        )
        .unwrap()
        .unwrap();
        assert!(output.index.is_none());
        let index = output.index().unwrap();
        assert_eq!(index["array"], false);
        let mut actual = String::new();
        output.read_to_string(&mut actual).unwrap();
        assert_eq!(actual, format!("[{text}]"));
        assert_eq!(index, crate::http::index_reader(actual.as_bytes()).unwrap());
    }

    #[test]
    fn object_order_and_incomplete_input() {
        let spans = [[1, 5, 6], [7, 11, 12]];
        let (mut file, len) = project(
            None,
            &spans,
            &[1, 0],
            1,
            &mut |_| Ok(br#""a":1,"b":2"#.to_vec()),
            "{",
            "}",
        )
        .unwrap()
        .unwrap();
        assert!(file.index.is_some());
        assert_eq!(
            file.index().unwrap(),
            crate::http::index_reader(br#"{"b":2,"a":1}"#.as_slice()).unwrap()
        );
        let mut out = String::new();
        file.read_to_string(&mut out).unwrap();
        assert_eq!(out, r#"{"b":2,"a":1}"#);
        assert_eq!(len, out.len() as u64);
        assert!(
            project(None, &spans, &[0], 1, &mut |_| Ok(vec![0]), "{", "}")
                .unwrap()
                .is_none()
        );
        assert!(project(None, &spans, &[1], 1, &mut |_| Err(BAD_SOURCE), "{", "}").is_err());
    }
}

#[test]
fn sparse_transform_positions_follow_sorted_output() {
    let plan = TransformPlan::compile("javascript", "return decimal(item).div(2)", false).unwrap();
    let (mut output, _) = project_replay(
        Some(&plan),
        &[[1, 1, 6], [7, 7, 8]].into_iter().collect(),
        &[1, 0].into_iter().collect(),
        1,
        &mut |_| Ok(br#""bad",6"#.to_vec()),
        ("[", "]"),
        Replay::Sparse,
        None,
    )
    .unwrap()
    .unwrap();
    assert_eq!(output.patches, [(3, r#"[0,null,"bad"]"#.into())]);
    let mut text = String::new();
    output.read_to_string(&mut text).unwrap();
    assert_eq!(text, "[3,null]");
}

#[test]
fn interleaved_pages_emit_a_single_contiguous_disk_run() {
    let member = format!(r#""{}""#, "a".repeat(8190));
    let page = vec![member.as_str(); 16].join(",");
    let spans: Vec<_> = (0..64)
        .map(|i| {
            let at = 1 + i * (member.len() as u32 + 1);
            [at, at, at + member.len() as u32]
        })
        .collect();
    let ids: Vec<_> = (0..16)
        .flat_map(|j| (0..4).map(move |p| p * 16 + j))
        .collect();
    let plan = TransformPlan::compile("javascript", "return {id:index,value:item}", false).unwrap();
    let mut reads = Vec::new();
    let (mut output, len) = project(
        Some(&plan),
        &spans,
        &ids,
        4,
        &mut |p| {
            reads.push(p);
            Ok(page.as_bytes().to_vec())
        },
        "[",
        "]",
    )
    .unwrap()
    .unwrap();
    assert_eq!(reads, [0, 1, 2, 3]);
    assert!(matches!(output.file, SpooledData::OnDisk(_)));
    assert_eq!(output.runs.len(), 1);
    let mut bytes = Vec::new();
    output.read_to_end(&mut bytes).unwrap();
    assert_eq!(len, bytes.len() as u64);
    let rows: Vec<serde_json::Value> = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(rows.len(), ids.len());
    for (row, id) in rows.iter().zip(ids) {
        assert_eq!(row["id"], id);
        assert_eq!(row["value"].as_str().unwrap().len(), 8190);
    }
}

#[test]
fn ordered_replay_offsets_follow_filtered_positions() {
    let pages = [br#""skip",4"#.as_slice(), br#""bad",6,"bad""#];
    let spans = [
        [1, 1, 7],
        [8, 8, 9],
        [10, 10, 15],
        [16, 16, 17],
        [18, 18, 23],
    ]
    .into_iter()
    .collect();
    let ids = (1..5).collect();
    let plan = TransformPlan::compile("javascript", "return decimal(item).div(2)", false).unwrap();
    for replay in [Replay::Sparse, Replay::Inline] {
        let (mut output, len) = project_replay(
            Some(&plan),
            &spans,
            &ids,
            2,
            &mut |i| Ok(pages[i].to_vec()),
            ("[", "]"),
            replay,
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(output.runs.len(), 1);
        let mut text = String::new();
        output.read_to_string(&mut text).unwrap();
        assert_eq!(len as usize, text.len());
        if replay == Replay::Sparse {
            assert_eq!(text, "[2,null,3,null]");
            assert_eq!(
                output.patches,
                [
                    (3, r#"[2,null,"bad"]"#.into()),
                    (10, r#"[4,null,"bad"]"#.into())
                ]
            );
        } else {
            assert_eq!(text, r#"[2,[2,null,"bad"],3,[4,null,"bad"]]"#);
            assert_eq!(output.inline, [[3, 14], [20, 14]]);
        }
    }
}

// A private spool is safe to discard on a malformed suffix, replay hole or
// cancelled request. The HTTP ticket sees it only after Engine::finish.
pub(super) struct ForwardFile {
    file: BufWriter<tempfile::SpooledTempFile>,
    bytes: u64,
    metrics: Option<ProjectedIndex>,
    count: usize,
}
impl ForwardFile {
    pub(super) fn new() -> Self {
        Self {
            file: BufWriter::with_capacity(256 << 10, tempfile::spooled_tempfile(256 << 10)),
            bytes: 0,
            metrics: Some(ProjectedIndex::new(b'[', usize::MAX)),
            count: 0,
        }
    }
    pub(super) fn push(&mut self, row: &[u8]) -> bool {
        self.bytes += row.len() as u64 + 1;
        if self.bytes >= LIMIT {
            return false;
        }
        if let Some(metrics) = &mut self.metrics {
            match crate::http::projected_breaks(row) {
                Some(n) => metrics.push(row.len() as u32 + 1, n),
                None => self.metrics = None,
            }
        }
        self.count += 1;
        self.file
            .write_all(if self.count == 1 { b"[" } else { b"," })
            .and_then(|_| self.file.write_all(row))
            .is_ok()
    }
    pub(super) fn finish(mut self, expected: usize) -> Result<(Output, u64), Failure> {
        if self.count != expected {
            return Err(BAD_SOURCE);
        }
        if self.count == 0 {
            self.file.write_all(b"[").map_err(|_| IO)?;
            self.bytes = 1;
        }
        self.file.write_all(b"]").map_err(|_| IO)?;
        let file = self.file.into_inner().map_err(|_| IO)?.into_inner();
        let len = self.bytes + 1;
        Ok((
            Output {
                file,
                runs: vec![Slot {
                    bytes: len as u32,
                    offset: 0,
                }],
                next: 0,
                consumed: 0,
                index: self.metrics.and_then(ProjectedIndex::finish_stream),
                inline: vec![],
                patches: vec![],
            },
            len,
        ))
    }
}

#[test]
fn forward_output_tracks_final_partial_pages() {
    for n in [0, 1, 191, 192, 193, 997, 2400] {
        let mut spool = ForwardFile::new();
        let row = br#"{"x":[1,2],"y":"\""}"#;
        let mut expected = ProjectedIndex::new(b'[', n);
        for _ in 0..n {
            assert!(spool.push(row));
            expected.push(
                row.len() as u32 + 1,
                crate::http::projected_breaks(row).unwrap(),
            );
        }
        let (mut output, len) = spool.finish(n).unwrap();
        assert_eq!(output.index, expected.finish());
        let mut body = Vec::new();
        output.read_to_end(&mut body).unwrap();
        assert_eq!(len as usize, body.len());
        assert_eq!(
            body,
            format!("[{}]", vec![std::str::from_utf8(row).unwrap(); n].join(",")).into_bytes()
        );
    }
}

#[test]
fn adaptive_counts_preserve_wide_values_and_unsorted_ranks() {
    let mut counts = Counts::<u8>::new(3 * BLOCK);
    for i in (0..3 * BLOCK).rev() {
        counts.set(
            i,
            match i / BLOCK {
                0 => 18,
                1 => (i % 17) as u32,
                _ if i == 2 * BLOCK => 100_000,
                _ => (i % 71) as u32,
            },
        );
    }
    assert!(matches!(counts.0[0], Block::Uniform(18)));
    assert!(matches!(counts.0[1], Block::Narrow(_)));
    assert!(matches!(counts.0[2], Block::Wide(_)));
    assert_eq!(counts.get(2 * BLOCK), 100_000);
    assert_eq!(counts.get(2 * BLOCK + 1), ((2 * BLOCK + 1) % 71) as u32);
}

#[test]
fn cached_line_counts_never_apply_to_transforms() {
    let spans = [[1, 1, 6], [7, 7, 8]].into_iter().collect();
    let ids = [1, 0].into_iter().collect();
    let cache = LineCache::new();
    let plan = TransformPlan::compile("javascript", "return {pos:index}", false).unwrap();
    for op in [None, None, Some(&plan)] {
        let (mut file, _) = project_replay(
            op,
            &spans,
            &ids,
            1,
            &mut |_| Ok(b"[1,2],0".to_vec()),
            ("[", "]"),
            Replay::Off,
            Some(&cache),
        )
        .unwrap()
        .unwrap();
        let mut output = Vec::new();
        file.read_to_end(&mut output).unwrap();
        assert_eq!(
            file.index().unwrap(),
            crate::http::index_reader(output.as_slice()).unwrap()
        );
        let counts = cache.get().unwrap();
        assert_eq!([counts.get(0), counts.get(1)], [0, 3]);
    }
}

#[test]
fn escaped_delimiters_at_each_word_boundary() {
    for n in 0..33 {
        let text = format!(r#"["{}\",]{{[\\",[],{{}}]"#, "x".repeat(n));
        assert_eq!(
            crate::http::projected_breaks(text.as_bytes()),
            Some(4),
            "{text}"
        );
        let truncated = format!(r#""{}\""#, "x".repeat(n));
        assert_eq!(crate::http::projected_breaks(truncated.as_bytes()), None);
    }
}
