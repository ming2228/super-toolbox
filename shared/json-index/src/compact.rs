//! Random-access byte ranges and output permutations. Only a complete block
//! with provably contiguous array elements can omit starts and key offsets.
const BLOCK: usize = 64;
// A two-million-row index has at most 12M words. Bits 24..28 store
// the signed residual width and bit 29 selects linear prediction.
const OFFSET: u32 = (1 << 24) - 1;
const PREDICTED: u32 = 1 << 29;
const TRIPLES: u32 = 1 << 30;
const WIDE: u32 = 1 << 31;
#[derive(Default, Debug, PartialEq)]
pub struct Spans {
    blocks: Vec<(u32, u32)>,
    words: Vec<u16>,
    tail: Vec<[u32; 3]>,
}
impl Spans {
    pub fn len(&self) -> usize {
        self.blocks.len() * BLOCK + self.tail.len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    // Predict end[j] = base + stride*(j+1) - 1. Store only the signed
    // correction. Accessing either endpoint takes at most two word reads,
    // regardless of the distance from the start of the block.
    fn encode_ends(&mut self, base: u32) -> u32 {
        let stride = (self.tail[BLOCK - 1][2] - base + 1 + BLOCK as u32 / 2) / BLOCK as u32;
        let mut residuals = [0u16; BLOCK];
        let mut bits = 0u32;
        for (j, s) in self.tail.iter().enumerate() {
            let diff = (s[2] - base + 1) as i32 - ((j as u32 + 1) * stride) as i32;
            residuals[j] = diff as u16;
            bits |= ((diff << 1) ^ (diff >> 31)) as u32;
        }
        let width = 32 - bits.leading_zeros();
        if width >= 16 {
            self.words
                .extend(self.tail.iter().map(|s| (s[2] - base) as u16));
            return 0;
        }
        self.words.reserve(1 + width as usize * (BLOCK / 16));
        self.words.push(stride as u16);
        if width != 0 {
            let mask = (1 << width) - 1;
            let mut pending = 0u32;
            let mut used = 0;
            for delta in residuals {
                pending |= (u32::from(delta) & mask) << used;
                used += width;
                if used >= 16 {
                    self.words.push(pending as u16);
                    used -= 16;
                    pending >>= 16;
                }
            }
        }
        PREDICTED | (width << 24)
    }
    pub fn push(&mut self, span: [u32; 3]) {
        self.tail.push(span);
        if self.tail.len() != BLOCK {
            return;
        }
        let base = self.tail[0][0];
        let mut pos = self.words.len() as u32;
        let fits = self.tail[BLOCK - 1][2]
            .checked_sub(base)
            .is_some_and(|n| n <= u16::MAX as u32);
        if fits
            && self
                .tail
                .iter()
                .enumerate()
                .all(|(i, s)| s[0] == s[1] && (i == 0 || s[0] == self.tail[i - 1][2] + 1))
        {
            pos |= self.encode_ends(base);
        } else if fits {
            pos |= TRIPLES;
            self.words
                .extend(self.tail.iter().flatten().map(|v| (v - base) as u16));
        } else {
            pos |= WIDE;
            for &v in self.tail.iter().flatten() {
                self.words.extend([v as u16, (v >> 16) as u16]);
            }
        }
        self.blocks.push((base, pos));
        self.tail.clear();
    }
    #[inline]
    pub fn get(&self, i: usize) -> Option<[u32; 3]> {
        let block = i / BLOCK;
        if block >= self.blocks.len() {
            return self.tail.get(i - self.blocks.len() * BLOCK).copied();
        }
        let (base, pos) = self.blocks[block];
        let j = i % BLOCK;
        if pos & WIDE != 0 {
            let p = (pos & !WIDE) as usize + 6 * j;
            return Some(std::array::from_fn(|k| {
                self.words[p + 2 * k] as u32 | (self.words[p + 2 * k + 1] as u32) << 16
            }));
        }
        if pos & TRIPLES != 0 {
            let p = (pos & !TRIPLES) as usize + 3 * j;
            return Some(std::array::from_fn(|k| base + self.words[p + k] as u32));
        }
        if pos & PREDICTED != 0 {
            let p = (pos & OFFSET) as usize;
            let width = ((pos >> 24) & 31) as usize;
            let stride = self.words[p] as u32;
            let boundary = |n: usize| {
                let prediction = n as u32 * stride;
                if width == 0 || n == 0 {
                    return base.wrapping_add(prediction);
                }
                let bit = (n - 1) * width;
                let at = p + 1 + bit / 16;
                let shift = bit % 16;
                let mut packed = self.words[at] as u32;
                if shift + width > 16 {
                    packed |= (self.words[at + 1] as u32) << 16
                }
                let signed = (((packed >> shift) << (32 - width)) as i32) >> (32 - width);
                base.wrapping_add(prediction).wrapping_add_signed(signed)
            };
            let start = boundary(j);
            return Some([start, start, boundary(j + 1).wrapping_sub(1)]);
        }
        let p = pos as usize + j;
        let start = if j == 0 {
            base
        } else {
            base + self.words[p - 1] as u32 + 1
        };
        Some([start, start, base + self.words[p] as u32])
    }
    pub fn iter(&self) -> impl ExactSizeIterator<Item = [u32; 3]> + Clone + '_ {
        (0..self.len()).map(|i| self.get(i).unwrap())
    }
}
impl FromIterator<[u32; 3]> for Spans {
    fn from_iter<T: IntoIterator<Item = [u32; 3]>>(values: T) -> Self {
        let mut s = Self::default();
        for v in values {
            s.push(v)
        }
        s
    }
}

// Dense filters use a bit per input row. Store cumulative counts per
// eight words so seeking to the middle never scans the full bitmap.
#[derive(Debug, Default)]
pub struct Ids {
    len: usize,
    repr: Repr,
}
#[derive(Debug, Default)]
enum Repr {
    #[default]
    Identity,
    Bitmap {
        bits: Vec<u64>,
        rank: Vec<u32>,
    },
    Packed {
        words: Vec<u32>,
        width: usize,
    },
}
impl Ids {
    pub fn len(&self) -> usize {
        self.len
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
    pub fn is_sorted(&self) -> bool {
        !matches!(self.repr, Repr::Packed { .. }) || self.iter().is_sorted()
    }
    pub(super) fn packed(n: usize, count: usize) -> Self {
        let width = (usize::BITS - n.saturating_sub(1).leading_zeros()).max(1) as usize;
        Self {
            len: 0,
            repr: Repr::Packed {
                words: vec![0; (width * count).div_ceil(32) + 1],
                width,
            },
        }
    }
    pub(super) fn push(&mut self, id: u32) {
        self.write_once(self.len, id);
    }
    // Stable bucket scatter writes disjoint positions into a zeroed array.
    pub(super) fn write_once(&mut self, index: usize, id: u32) {
        let Repr::Packed { words, width } = &mut self.repr else {
            unreachable!()
        };
        let bit = index * *width;
        let (i, shift) = (bit / 32, bit % 32);
        words[i] |= id << shift;
        if shift + *width > 32 {
            words[i + 1] |= id >> (32 - shift);
        }
        self.len += 1;
    }
    pub fn get(&self, index: usize) -> Option<u32> {
        if index >= self.len {
            return None;
        }
        Some(match &self.repr {
            Repr::Identity => index as u32,
            Repr::Packed { words, width } => {
                let bit = index * width;
                let i = bit / 32;
                (((words[i] as u64 | (words[i + 1] as u64) << 32) >> (bit % 32))
                    & ((1u64 << width) - 1)) as u32
            }
            Repr::Bitmap { bits, rank } => {
                let b = rank.partition_point(|&v| v <= index as u32) - 1;
                let mut left = index as u32 - rank[b];
                let mut i = b * 8;
                while left >= bits[i].count_ones() {
                    left -= bits[i].count_ones();
                    i += 1
                }
                let mut word = bits[i];
                for _ in 0..left {
                    word &= word - 1
                }
                i as u32 * 64 + word.trailing_zeros()
            }
        })
    }
    pub fn iter(&self) -> impl ExactSizeIterator<Item = u32> + Clone + '_ {
        self.iter_from(0)
    }
    pub(super) fn iter_from(
        &self,
        first: usize,
    ) -> impl ExactSizeIterator<Item = u32> + Clone + '_ {
        let mut i = 0;
        let mut word = 0u64;
        if let Repr::Bitmap { bits, .. } = &self.repr {
            if let Some(id) = self.get(first) {
                i = id as usize / 64 + 1;
                word = bits[i - 1] & (u64::MAX << (id % 64));
            }
        }
        (first..self.len).map(move |k| match &self.repr {
            Repr::Bitmap { bits, .. } => {
                while word == 0 {
                    word = bits[i];
                    i += 1
                }
                let id = (i - 1) as u32 * 64 + word.trailing_zeros();
                word &= word - 1;
                id
            }
            _ => self.get(k).unwrap(),
        })
    }
}
impl Ids {
    pub(super) fn extend<T: IntoIterator<Item = u32>>(&mut self, iter: T) {
        for id in iter {
            self.push(id)
        }
    }
}
impl FromIterator<u32> for Ids {
    fn from_iter<T: IntoIterator<Item = u32>>(iter: T) -> Self {
        let v: Vec<_> = iter.into_iter().collect();
        let mut s = Self::packed(v.iter().max().copied().unwrap_or(0) as usize + 1, v.len());
        s.extend(v);
        s
    }
}
#[cfg(test)]
impl<const N: usize> PartialEq<[u32; N]> for Ids {
    fn eq(&self, r: &[u32; N]) -> bool {
        self.iter().eq(r.iter().copied())
    }
}

#[derive(Default)]
pub(super) struct Selection {
    bits: Vec<u64>,
    len: usize,
}
impl Selection {
    pub fn keep(&mut self, id: usize) {
        if self.bits.len() <= id / 64 {
            self.bits.resize(id / 64 + 1, 0)
        }
        self.bits[id / 64] |= 1 << (id % 64);
        self.len += 1;
    }
    pub fn finish(self, n: usize, all: bool) -> Ids {
        if all || self.len == n {
            return Ids {
                len: n,
                ..Ids::default()
            };
        }
        let mut sum = 0;
        let rank = self
            .bits
            .chunks(8)
            .map(|block| {
                let before = sum;
                sum += block.iter().map(|v| v.count_ones()).sum::<u32>();
                before
            })
            .collect();
        let result = Ids {
            len: self.len,
            repr: Repr::Bitmap {
                bits: self.bits,
                rank,
            },
        };
        if self.len * 32 < n {
            let mut packed = Ids::packed(n, self.len);
            packed.extend(result.iter());
            packed
        } else {
            result
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compact_wide_and_partial_blocks_share_exact_boundaries() {
        let mut rows = vec![];
        let mut end = 0;
        for i in 0..(BLOCK * 6 + 3) {
            let start = end + if i == BLOCK + 3 { 5 } else { 1 };
            let value = start + if i == BLOCK * 2 + 2 { 10 } else { 0 };
            end = value + if i == BLOCK * 3 + 5 { 65536 } else { 17 };
            rows.push([start, value, end])
        }
        let index: Spans = rows.iter().copied().collect();
        assert_eq!(index.words.len(), 3 + BLOCK * (2 * 3 + 6));
        assert!(index.iter().eq(rows.iter().copied()));
        assert_eq!(index.get(rows.len()), None);
        let mut boundary = Spans::default();
        for i in 0..64 {
            let p = u32::MAX - 127 + 2 * i;
            boundary.push([p, p, p + 1])
        }
        assert_eq!(boundary.get(63).unwrap()[2], u32::MAX);
    }
    #[test]
    fn predicted_random_access_all_widths() {
        let mut index = Spans::default();
        let mut ends = vec![];
        let mut start = 0;
        for correction in [0, 5, 82, 380, 2400] {
            for j in 0..BLOCK {
                let size = if j % 2 == 0 {
                    500 + correction
                } else if correction > 500 {
                    500
                } else {
                    500 - correction
                };
                ends.push([start, start, start + size - 1]);
                index.push(*ends.last().unwrap());
                start += size;
            }
        }
        assert!(index.iter().eq(ends.iter().copied()));
        assert_eq!(
            index.words.len(),
            1 + (1 + 16) + (1 + 32) + (1 + 40) + BLOCK * 6
        );
    }
    #[test]
    fn signed_residuals_straddling_words_and_full_width_fallback() {
        let mut spans = Spans::default();
        let mut rows = vec![];
        let mut start = 0u32;
        for width in 1..=16 {
            let error = 1u32 << (width - 1);
            // One larger member followed by short ones keeps total length
            // below 64 KiB but creates a large cumulative error.
            for i in 0..BLOCK {
                let size = if i == 0 { error + 1 } else { 1 };
                let span = [start, start, start + size];
                spans.push(span);
                rows.push(span);
                start += size + 1;
            }
        }
        assert!(spans.iter().eq(rows));
        assert_eq!(spans.blocks.last().unwrap().1 & !OFFSET, 0);
    }
    #[test]
    fn packed_cross_word_permutations() {
        for n in [1, 2, 3, 31, 32, 33, 255, 256, 257, 500000, 2000000] {
            let rows: Vec<_> = (0..1025).map(|i| n - 1 - (i * 7919) % n).collect();
            let ids: Ids = rows.iter().copied().collect();
            assert!(ids.iter().eq(rows));
            assert_eq!(ids.get(ids.len()), None);
        }
    }
    #[test]
    fn seek_dense_sparse_all_and_empty() {
        for step in [1, 2, 17, 128, 100000] {
            let mut selection = Selection::default();
            let want: Vec<_> = (0..10000)
                .step_by(step)
                .filter(|&i| step == 1 || i < 300 || i >= 2048)
                .collect();
            for &i in want.iter().rev() {
                selection.keep(i)
            }
            let ids = selection.finish(10000, false);
            for (k, &i) in want.iter().enumerate() {
                assert_eq!(ids.get(k), Some(i as u32));
                assert!(ids
                    .iter_from(k)
                    .take(7)
                    .eq(want[k..].iter().take(7).map(|&v| v as u32)));
            }
            assert_eq!(ids.iter_from(want.len()).next(), None);
        }
        assert!(Selection::default().finish(90, false).is_empty());
    }
}
