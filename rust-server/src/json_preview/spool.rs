//! One anonymous result file. The storage snapshot is always read in physical
//! order, including when the sort permutation is completely random.
use super::{Failure, BAD_SOURCE};
use json_preflight::TransformPlan;
use std::fs::File;
use std::io::{self, BufWriter, Read, Write};

const TOO_LARGE: Failure = (413, "JSON 结果必须小于 4 GiB");
const IO: Failure = (507, "无法读写 JSON 临时文件，请检查磁盘空间和权限");
const LIMIT: u64 = u32::MAX as u64;

#[derive(Clone, Copy, Default)]
struct Slot {
    // Zero means unselected. Selected rows reserve one extra byte for
    // either the opening delimiter or the separator before the member.
    bytes: u32,
    offset: u32,
}

// Keep the bytes in physical order. Only the small offset table is sorted.
// Merge contiguous runs so unsorted results use sequential file reads.
pub(crate) struct Output {
    file: File,
    runs: Vec<Slot>,
    next: usize,
    consumed: u32,
}
impl Output {
    pub(crate) fn rewind(&mut self) {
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
            #[cfg(unix)]
            {
                use std::os::unix::fs::FileExt;
                self.file.read_exact_at(target, offset)?;
            }
            #[cfg(not(unix))]
            {
                use std::io::Seek;
                self.file.seek(io::SeekFrom::Start(offset))?;
                self.file.read_exact(target)?;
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

pub(super) fn project(
    plan: Option<&TransformPlan>,
    spans: &[[u32; 3]],
    ids: &[u32],
    parts: usize,
    read: &mut impl FnMut(usize) -> Result<Vec<u8>, Failure>,
    open: &str,
    close: &str,
) -> Result<Option<(Output, u64)>, Failure> {
    if !matches!((open, close), ("[", "]") | ("{", "}")) {
        return Ok(None);
    }
    let mut slots = vec![Slot::default(); spans.len()];
    for &id in ids {
        let slot = slots.get_mut(id as usize).ok_or(BAD_SOURCE)?;
        let [start, _, end] = spans[id as usize];
        if slot.bytes != 0 || end <= start {
            return Err(BAD_SOURCE);
        }
        slot.bytes = (end - start).checked_add(1).ok_or(TOO_LARGE)?;
    }
    let mut file = BufWriter::with_capacity(256 << 10, tempfile::tempfile().map_err(|_| IO)?);
    let mut row = Vec::new();
    let mut total = 0u64;
    if ids.is_empty() {
        file.write_all(open.as_bytes()).map_err(|_| IO)?;
        total = 1;
    }
    let mut base = open.len();
    let mut i = 0;
    let mut remaining = ids.len();
    for part in 0..parts {
        if remaining == 0 {
            break;
        }
        let page = read(part)?;
        let end = base + page.len();
        while i < spans.len() && (spans[i][0] as usize) < end {
            let index = i;
            i += 1;
            let slot = &mut slots[index];
            if slot.bytes == 0 {
                continue;
            }
            remaining -= 1;
            let [start, _, stop] = spans[index].map(|v| v as usize);
            if start < base || stop > end {
                return Ok(None);
            }
            let member = &page[start - base..stop - base];
            row.clear();
            row.push(if ids[0] as usize == index {
                open.as_bytes()[0]
            } else {
                b','
            });
            if let Some(plan) = plan {
                if !plan.apply(member, index, spans.len(), &mut row) {
                    return Ok(None);
                }
            } else {
                row.extend_from_slice(member);
            }
            slot.bytes = u32::try_from(row.len()).map_err(|_| TOO_LARGE)?;
            slot.offset = total as u32;
            total += u64::from(slot.bytes);
            if total >= LIMIT {
                return Err(TOO_LARGE);
            }
            file.write_all(&row).map_err(|_| IO)?;
        }
        base = end + 1;
    }
    if remaining != 0 {
        return Err(BAD_SOURCE);
    }
    file.write_all(close.as_bytes()).map_err(|_| IO)?;
    let file = file.into_inner().map_err(|_| IO)?;
    let mut runs: Vec<Slot> = Vec::new();
    for slot in ids
        .iter()
        .map(|id| slots[*id as usize])
        .chain(std::iter::once(if ids.is_empty() {
            Slot {
                offset: 0,
                bytes: 2,
            }
        } else {
            Slot {
                offset: total as u32,
                bytes: 1,
            }
        }))
    {
        if let Some(last) = runs
            .last_mut()
            .filter(|r| r.offset + r.bytes == slot.offset)
        {
            last.bytes += slot.bytes;
        } else {
            runs.push(slot);
        }
    }
    Ok(Some((
        Output {
            file,
            runs,
            next: 0,
            consumed: 0,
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
            let mut actual = String::new();
            file.read_to_string(&mut actual).unwrap();
            assert_eq!(actual, expected);
            assert_eq!(len, actual.len() as u64);
        }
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
