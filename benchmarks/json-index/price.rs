// Benchmark for the generated compact JSON array. Only numeric top-level price.
#[allow(dead_code)]
mod index;
use std::convert::TryInto;
const N: usize = 500000;
const BLOCK: usize = 1048576;

// Skip escaped strings and nested keys. The fixture uses unescaped field names.
fn price(row: &[u8]) -> (usize, usize) {
    let mut depth = 0;
    let mut i = 0;
    while i < row.len() {
        match row[i] {
            b'{' | b'[' => depth += 1,
            b'}' | b']' => depth -= 1,
            b'"' => {
                let start = i + 1;
                i += 1;
                while row[i] != b'"' {
                    if row[i] == b'\\' {
                        i += 1;
                    }
                    i += 1;
                }
                if depth == 1 && &row[start..i] == b"price" && row[i + 1] == b':' {
                    let begin = i + 2;
                    let mut end = begin;
                    while matches!(row[end], b'0'..=b'9' | b'.') {
                        end += 1;
                    }
                    return (begin, end - begin);
                }
            }
            _ => {}
        }
        i += 1;
    }
    panic!("missing price")
}
#[derive(Default)]
struct Bench {
    #[cfg(scripts)]
    packed: Vec<u8>,
    root: index::Scan,
    offsets: Vec<(u32, u32)>,
    values: Vec<f64>,
    hits: Vec<u32>,
    pos: usize,
    row: usize,
    partial: Vec<u8>,
}
impl Bench {
    fn begin(&mut self, stage: usize) {
        self.pos = 0;
        self.row = 0;
        self.hits.clear();
        if stage == 1 {
            assert_eq!(self.root.rows.len(), N * 13);
            self.offsets.reserve_exact(N);
        }
        #[cfg(scripts)]
        if stage == 1 {
            self.values.reserve_exact(N);
        }
        if stage == 3 {
            self.values.reserve_exact(N);
        }
    }
    fn feed(&mut self, stage: usize, data: &[u8]) {
        if stage == 0 {
            return self.root.push(data);
        }
        let limit = self.pos + data.len();
        while self.row < N {
            let i = self.row;
            let (at, len) = if stage == 1 {
                let r = &self.root.rows[13 * i..];
                (
                    u32::from_le_bytes(r[..4].try_into().unwrap()),
                    u32::from_le_bytes(r[4..8].try_into().unwrap()),
                )
            } else {
                self.offsets[i]
            };
            let start = at as usize;
            let end = start + len as usize;
            if start >= limit {
                break;
            }
            let slice = &data[start.saturating_sub(self.pos)..end.min(limit) - self.pos];
            if end > limit {
                self.partial.extend_from_slice(slice);
                break;
            }
            let bytes = if self.partial.is_empty() {
                slice
            } else {
                self.partial.extend_from_slice(slice);
                &self.partial
            };
            let raw = if stage == 1 {
                let (p, n) = price(bytes);
                self.offsets.push((at + p as u32, n as u32));
                &bytes[p..p + n]
            } else {
                bytes
            };
            let value = std::str::from_utf8(raw).unwrap().parse::<f64>().unwrap();
            #[cfg(scripts)]
            self.values.push(value);
            #[cfg(not(scripts))]
            if stage == 3 {
                self.values.push(value);
            }
            #[cfg(not(scripts))]
            if value > 100. {
                self.hits.push(i as u32);
            }
            self.row += 1;
            self.partial.clear();
        }
        self.pos = limit;
    }
    fn cached(&mut self, cut: f64) {
        self.hits.clear();
        for (i, &v) in self.values.iter().enumerate() {
            if v > cut {
                self.hits.push(i as u32);
            }
        }
    }
    fn verify(&self, stage: usize, cut: u32) -> usize {
        if stage == 0 {
            return self.root.rows.len() / 13;
        }
        assert_eq!(self.offsets.len(), N);
        assert_eq!(self.row, N);
        let mut actual = self.hits.iter();
        for i in 0..N {
            let cents = ((i * 7919) % 20000) as u32;
            if stage >= 3 {
                assert_eq!(self.values[i], cents as f64 / 100.);
            }
            if cents > cut {
                assert_eq!(actual.next(), Some(&(i as u32)));
            }
        }
        assert_eq!(actual.next(), None);
        self.hits.len()
    }
}
#[cfg(all(not(scripts), not(target_arch = "wasm32")))]
fn main() {
    use std::{
        io::{Read, Seek},
        time::Instant,
    };
    let mut f = std::fs::File::open(std::env::args().nth(1).unwrap()).unwrap();
    let mut b = Bench::default();
    let mut buf = vec![0; BLOCK];
    let last: usize = std::env::args().nth(2).unwrap().parse().unwrap();
    let mut results = vec![];
    for stage in 0..=last {
        let t = Instant::now();
        if stage < 4 {
            f.rewind().unwrap();
            b.begin(stage);
            loop {
                let n = f.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                b.feed(stage, &buf[..n]);
            }
        } else {
            b.cached(100.);
        }
        let ms = t.elapsed().as_secs_f64() * 1000.;
        results.push([ms, b.verify(stage, 10000) as f64]);
    }
    println!("{:?}", results);
}
#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    thread_local! {pub(super) static B:std::cell::RefCell<Bench>=Default::default();}
    #[no_mangle]
    pub extern "C" fn input() -> *mut u8 {
        Box::leak(vec![0; BLOCK].into_boxed_slice()).as_mut_ptr()
    }
    #[no_mangle]
    pub extern "C" fn begin(stage: usize) {
        B.with(|b| b.borrow_mut().begin(stage))
    }
    #[no_mangle]
    pub unsafe extern "C" fn feed(stage: usize, p: *const u8, n: usize) {
        B.with(|b| b.borrow_mut().feed(stage, std::slice::from_raw_parts(p, n)))
    }
    #[no_mangle]
    pub extern "C" fn cached(cut: f64) {
        B.with(|b| b.borrow_mut().cached(cut))
    }
    #[no_mangle]
    pub extern "C" fn verify(stage: usize) -> usize {
        B.with(|b| b.borrow().verify(stage, 10000))
    }
}
#[cfg(all(scripts, not(optimized)))]
include!("script-projection.rs");
#[cfg(optimized)]
mod price_ast;
#[cfg(optimized)]
include!("optimized.rs");
