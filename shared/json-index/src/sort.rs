//! Bounded single-threaded sorting. Replay may append earlier source IDs
//! late, so source position is always the last comparison component.
use super::{compact::Selection, Ids};
use std::collections::HashMap;

pub(super) const SAMPLE: usize = 1024;
const EMPTY: u16 = u16::MAX;

// Narrow keys use their source ID as address. Empty slots are filtered
// rows, including gaps left while a sandbox batch is outstanding.
pub(super) struct Dense {
    base: i64,
    slots: Vec<u16>,
    lo: u16,
    hi: u16,
    count: usize,
}
impl Dense {
    pub fn probe(rows: &[(i32, u32)]) -> Option<Self> {
        let &(value, _) = rows.first()?;
        let mut keys = Self {
            base: value as i64 - 32767,
            slots: Vec::with_capacity(rows.len()),
            lo: EMPTY,
            hi: 0,
            count: 0,
        };
        for &(n, i) in rows {
            if !keys.try_add(n as i64, i) {
                return None;
            }
        }
        Some(keys)
    }
    pub fn try_add(&mut self, n: i64, i: u32) -> bool {
        let Some(key) = n.checked_sub(self.base).and_then(|v| u16::try_from(v).ok()) else {
            return false;
        };
        let id = i as usize;
        if key == EMPTY || i32::try_from(n).is_err() || id > (self.count + SAMPLE) * 2 {
            return false;
        }
        if self.slots.len() <= id {
            self.slots.resize(id + 1, EMPTY)
        }
        debug_assert_eq!(self.slots[id], EMPTY);
        self.slots[id] = key;
        self.lo = self.lo.min(key);
        self.hi = self.hi.max(key);
        self.count += 1;
        true
    }
    fn rows(&self) -> impl Iterator<Item = (u16, u32)> + '_ {
        self.slots
            .iter()
            .enumerate()
            .filter(|&(_, k)| *k != EMPTY)
            .map(|(i, &k)| (k, i as u32))
    }
    pub fn expand(self) -> Vec<(i32, u32)> {
        let mut out = Vec::with_capacity(self.count + 1);
        out.extend(self.rows().map(|(k, i)| ((k as i64 + self.base) as i32, i)));
        out
    }
    pub fn finish(self, total: usize, desc: bool) -> Ids {
        let rank = |k: u16| if desc { self.hi - k } else { k - self.lo } as usize;
        let mut heads = vec![0u32; 1 + (self.hi - self.lo) as usize];
        let mut ordered = true;
        let mut prev = 0;
        for (k, _) in self.rows() {
            let r = rank(k);
            heads[r] += 1;
            ordered &= prev <= r;
            prev = r;
        }
        if ordered {
            return ordered_ids(self.rows().map(|(_, i)| i), self.count, total);
        }
        let mut start = 0;
        for h in &mut heads {
            let count = *h;
            *h = start;
            start += count;
        }
        // Scatter directly to the final bit-packed output, avoiding a
        // permutation-sized temporary allocation and separate packing pass.
        let mut out = Ids::packed(total, self.count);
        for (k, id) in self.rows() {
            let head = &mut heads[rank(k)];
            out.write_once(*head as usize, id);
            *head += 1;
        }
        out
    }
}
pub(super) fn ordered_ids(rows: impl Iterator<Item = u32>, count: usize, total: usize) -> Ids {
    let mut selection = Selection::default();
    if count != total {
        for id in rows {
            selection.keep(id as usize)
        }
    }
    selection.finish(total, count == total)
}

// Intern up to 4096 distinct text keys. The comparison sort contains
// just the first representative of each bucket. Additional distinct keys
// use ordinary entries and never grow this map further.
#[derive(Default)]
pub(super) struct TextBuckets {
    map: HashMap<Box<str>, Vec<u32>>,
    disabled: bool,
    overhead: usize,
    pub extra: usize,
}
impl TextBuckets {
    pub fn add(&mut self, text: &str, id: u32, budget: &mut usize) -> Result<bool, String> {
        if let Some(bucket) = self.map.get_mut(text) {
            *budget = budget
                .checked_sub(4)
                .ok_or("result index budget exceeded")?;
            bucket.push(id);
            self.extra += 1;
            return Ok(true);
        }
        // A unique sample (e.g. order IDs) gets no benefit from a
        // dictionary. Restore the original per-key budget in that case.
        if self.map.len() == SAMPLE && self.extra == 0 {
            self.map = HashMap::new();
            self.disabled = true;
            *budget += std::mem::take(&mut self.overhead);
        }
        let intern = !self.disabled && self.map.len() < 4096;
        let overhead = if intern { 64 + text.len() } else { 0 };
        let charge = text.len() + overhead;
        *budget = budget
            .checked_sub(charge)
            .ok_or("sort key budget exceeded")?;
        if intern {
            self.overhead += overhead;
            self.map.insert(text.into(), vec![id]);
        }
        Ok(false)
    }
    pub fn emit(&mut self, text: &str, out: &mut Ids) -> bool {
        if let Some(mut ids) = self.map.remove(text) {
            if !ids.is_sorted() {
                ids.sort_unstable()
            }
            out.extend(ids);
            true
        } else {
            false
        }
    }
}

// American flag MSD radix partition on the signed key, in place. Tiny
// partitions and equal keys use the ordinary comparison sort with ID ties.
pub(super) fn integers(rows: &mut [(i32, u32)], desc: bool) {
    let key = |&(n, i): &(i32, u32)| (if desc { !n } else { n }, i);
    if rows.iter().map(key).is_sorted() {
        return;
    }
    fn pass(rows: &mut [(i32, u32)], desc: bool, shift: u32) {
        if rows.len() < 4096 {
            rows.sort_unstable_by_key(|&(n, i)| (if desc { !n } else { n }, i));
            return;
        }
        let byte =
            |n: i32| ((((if desc { !n } else { n }) as u32 ^ (1 << 31)) >> shift) & 255) as usize;
        let mut end = [0usize; 256];
        for &(n, _) in rows.iter() {
            end[byte(n)] += 1
        }
        let mut next = [0usize; 256];
        let mut sum = 0;
        for i in 0..256 {
            next[i] = sum;
            sum += end[i];
            end[i] = sum;
        }
        for b in 0..256 {
            while next[b] < end[b] {
                let target = byte(rows[next[b]].0);
                if b != target {
                    rows.swap(next[b], next[target])
                }
                next[target] += 1;
            }
        }
        let mut start = 0;
        for stop in end {
            let part = &mut rows[start..stop];
            if part.len() > 1 {
                if shift == 0 {
                    part.sort_unstable_by_key(|e| e.1)
                } else {
                    pass(part, desc, shift - 8)
                }
            }
            start = stop;
        }
    }
    pass(rows, desc, 24)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Engine, Key};

    #[test]
    fn radix_orders_all_signed_bytes_and_equal_keys() {
        for desc in [false, true] {
            let mut a: Vec<_> = (0..50000u32)
                .rev()
                .map(|i| {
                    let n = match i % 7 {
                        0 => i32::MIN,
                        1 => i32::MAX,
                        2 => i as i32 % 13 - 7,
                        _ => i.wrapping_mul(214013).wrapping_add(2531011) as i32,
                    };
                    (n, i)
                })
                .collect();
            let mut expected = a.clone();
            expected.sort_unstable_by_key(|&(n, i)| (if desc { !n } else { n }, i));
            integers(&mut a, desc);
            assert_eq!(a, expected);
        }
    }
    fn engine(n: usize, desc: bool) -> Engine {
        let mut e = Engine::new(r#"{"lang":"javascript","sort":"return item"}"#).unwrap();
        e.desc = desc;
        e.length = n;
        e.processed = n;
        e.released = true;
        e
    }
    #[test]
    fn late_replies_scatter_in_source_id_order() {
        for desc in [false, true] {
            let mut e = engine(10000, desc);
            let mut ids: Vec<u32> = (0..10000).filter(|i| i % 11 != 0).collect();
            let value = |i: u32| (i % 17) as i64 - 9;
            for &i in ids
                .iter()
                .filter(|i| **i % 5 != 0)
                .chain(ids.iter().filter(|i| **i % 5 == 0))
            {
                e.add(i, Key::Small(value(i))).unwrap()
            }
            assert!(e.dense.is_some());
            ids.sort_by_key(|&i| if desc { -value(i) } else { value(i) });
            assert!(e.finish().unwrap().iter().eq(ids));
        }
    }
    #[test]
    fn dense_ordered_and_late_promotion() {
        for outlier in [None, Some(i64::MAX), Some(i64::MIN)] {
            let mut e = engine(3000, false);
            for i in 0..2999 {
                e.add(i, Key::Small(i as i64)).unwrap()
            }
            assert!(e.dense.is_some());
            e.add(2999, Key::Small(outlier.unwrap_or(2999))).unwrap();
            assert_eq!(e.dense.is_none(), outlier.is_some());
            let ids = e.finish().unwrap();
            if outlier == Some(i64::MIN) {
                assert!(ids.iter().eq([2999].into_iter().chain(0..2999)))
            } else {
                assert!(ids.iter().eq(0..3000))
            }
        }
        let mut e = engine(3000, false);
        for i in 0..2999 {
            e.add(i, Key::Small(i as i64)).unwrap()
        }
        e.add(2999, Key::Number(crate::Decimal::parse("10.5").unwrap()))
            .unwrap();
        assert!(e
            .finish()
            .unwrap()
            .iter()
            .eq((0..11).chain([2999]).chain(11..2999)));
    }
    #[test]
    fn unique_text_releases_dictionary_and_restores_flat_budget() {
        let mut e = engine(10000, false);
        let budget = e.remaining;
        for i in 0..10000 {
            e.add(i, Key::Text(format!("{i:04}").into())).unwrap()
        }
        assert!(e.texts.disabled && e.texts.map.is_empty());
        assert_eq!(
            budget - e.remaining,
            10000 * (std::mem::size_of::<(u32, Key)>() + 4)
        );
        assert!(e.finish().unwrap().iter().eq(0..10000))
    }
    #[test]
    fn text_buckets_keep_ties_after_replay_and_overflow() {
        let mut e = engine(5006, true);
        e.add(0, Key::Text("0001".into())).unwrap();
        for i in 0..5000 {
            e.add(5001 - i, Key::Text(format!("{i:04}").into()))
                .unwrap()
        }
        e.add(1, Key::Text("4999".into())).unwrap();
        e.add(5002, Key::Text("0001".into())).unwrap();
        e.add(5003, Key::Small(1)).unwrap();
        e.add(5004, Key::Last).unwrap();
        e.add(5005, Key::Number(crate::Decimal::parse("1.5").unwrap()))
            .unwrap();
        assert_eq!(e.texts.map.len(), 4096);
        assert_eq!(e.texts.extra, 2);
        assert!(e
            .finish()
            .unwrap()
            .iter()
            .eq((1..5000).chain([0, 5000, 5002, 5001, 5005, 5003, 5004])));
    }
}
