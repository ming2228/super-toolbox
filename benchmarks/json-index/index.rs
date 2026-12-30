// Benchmark only. Input is a valid UTF-8 JSON array of objects, <4 GiB.
// Parent (root) and ordinal are implicit. Count top-level properties per row.
use std::convert::TryInto;
const BLOCK: usize = 1 << 20;
#[derive(Default)]
pub(crate) struct Scan {
    pos: u32,
    depth: u32,
    start: u32,
    keys: u32,
    string: bool,
    ss: u32,
    esc: bool,
    hex: u8,
    unit: u32,
    high: bool,
    bytes: u32,
    utf16: u32,
    points: u32,
    pub(crate) rows: Vec<u8>,
    long: Vec<u8>,
}
impl Scan {
    pub(crate) fn push(&mut self, buf: &[u8]) {
        for &c in buf {
            let p = self.pos;
            self.pos += 1;
            if self.string {
                if self.hex > 0 {
                    self.unit = self.unit * 16 + (c as char).to_digit(16).unwrap();
                    self.hex -= 1;
                    if self.hex == 0 {
                        let n = self.unit;
                        self.utf16 += 1;
                        if self.high {
                            assert!((0xdc00..0xe000).contains(&n));
                            self.high = false;
                            self.bytes += 4;
                            self.points += 1;
                        } else if (0xd800..0xdc00).contains(&n) {
                            self.high = true;
                        } else {
                            self.bytes += 1 + (n > 127) as u32 + (n > 2047) as u32;
                            self.points += 1;
                        }
                    }
                } else if self.esc {
                    self.esc = false;
                    if c == b'u' {
                        self.hex = 4;
                        self.unit = 0;
                    } else {
                        self.bytes += 1;
                        self.utf16 += 1;
                        self.points += 1;
                    }
                } else if c == b'\\' {
                    self.esc = true;
                } else if c == b'"' {
                    self.string = false;
                    if p - self.ss - 1 >= 65536 {
                        for v in [
                            self.ss,
                            p - self.ss + 1,
                            self.bytes,
                            self.utf16,
                            self.points,
                        ] {
                            self.long.extend(v.to_le_bytes());
                        }
                    }
                } else {
                    self.bytes += 1;
                    if c & 192 != 128 {
                        self.points += 1;
                        self.utf16 += 1 + (c >= 240) as u32;
                    }
                }
                continue;
            }
            match c {
                b'"' => {
                    self.string = true;
                    self.ss = p;
                    self.bytes = 0;
                    self.utf16 = 0;
                    self.points = 0;
                }
                b'[' | b'{' => {
                    if self.depth == 1 {
                        assert_eq!(c, b'{');
                        self.start = p;
                        self.keys = 0;
                    }
                    self.depth += 1;
                }
                b':' => {
                    if self.depth == 2 {
                        self.keys += 1;
                    }
                }
                b']' | b'}' => {
                    self.depth -= 1;
                    if self.depth == 1 {
                        for v in [self.start, p - self.start + 1, self.keys] {
                            self.rows.extend(v.to_le_bytes());
                        }
                        self.rows.push(1); // object
                    }
                }
                _ => {}
            }
        }
    }
    fn stats(&self) -> [u32; 6] {
        assert!(self.depth == 0 && !self.string);
        // Outside the timed section. First record is variable, remaining records
        // have a 799 byte body and one comma. JS verifies both endpoints.
        let mut expected = 1u32;
        for (i, row) in self.rows.chunks_exact(13).enumerate() {
            let field = |n: usize| u32::from_le_bytes(row[n..n + 4].try_into().unwrap());
            assert_eq!(field(0), expected);
            if i > 0 {
                assert_eq!(field(4), 799);
            }
            assert_eq!(field(8), 8);
            assert_eq!(row[12], 1);
            expected += field(4) + 1;
        }
        [
            self.pos,
            self.rows.len() as u32,
            self.long.len() as u32,
            self.rows.capacity() as u32,
            self.long.capacity() as u32,
            BLOCK as u32,
        ]
    }
}
#[cfg(not(target_arch = "wasm32"))]
fn main() {
    use std::{io::Read, time::Instant};
    let mut f = std::fs::File::open(std::env::args().nth(1).unwrap()).unwrap();
    if f.metadata().unwrap().len() <= 10 * BLOCK as u64 {
        println!("null");
        return;
    }
    let t = Instant::now();
    let mut s = Scan::default();
    let mut buf = vec![0; BLOCK];
    loop {
        let n = f.read(&mut buf).unwrap();
        if n == 0 {
            break;
        }
        s.push(&buf[..n]);
    }
    let ms = t.elapsed().as_secs_f64() * 1000.;
    println!(
        "[{}, {:?}, {:?}, {:?}, {:?}]",
        ms,
        s.stats(),
        &s.rows[..13],
        &s.rows[s.rows.len() - 13..],
        s.long
    );
}
#[cfg(all(target_arch = "wasm32", not(price_bench)))]
mod wasm {
    use super::*;
    thread_local! {static STATE:std::cell::RefCell<Scan>=Default::default();}
    #[no_mangle]
    pub extern "C" fn input() -> *mut u8 {
        Box::leak(vec![0; BLOCK].into_boxed_slice()).as_mut_ptr()
    }
    #[no_mangle]
    pub unsafe extern "C" fn feed(ptr: *const u8, n: usize) {
        STATE.with(|s| s.borrow_mut().push(std::slice::from_raw_parts(ptr, n)))
    }
    #[no_mangle]
    pub extern "C" fn stats() -> *const u32 {
        STATE.with(|s| {
            let s = s.borrow();
            let mut a = s.stats().to_vec();
            a.extend([s.rows.as_ptr() as u32, s.long.as_ptr() as u32]);
            Box::leak(a.into_boxed_slice()).as_ptr()
        })
    }
}
