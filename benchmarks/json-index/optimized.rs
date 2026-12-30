// Fixture-specific compressed column and bounded, multi-block interpreter calls.
const GROUP: usize = 2048;
impl Bench {
    fn compact(&mut self) {
        assert_eq!(self.values.len(), N);
        self.packed.reserve_exact(N * 2);
        for &value in &self.values {
            let cents = (value * 100.).round() as u16;
            assert!(cents < 20000 && cents as f64 / 100. == value);
            self.packed.extend((0x4e00 + cents).to_le_bytes());
        }
    }
    fn bitmap(&mut self, lang: &str, src: &str) -> Option<*const u8> {
        let cut = price_ast::lower(lang, src)?;
        assert_eq!(self.values.len(), N);
        self.packed.resize(N / 8, 0);
        for (chunk, byte) in self.values.chunks_exact(8).zip(&mut self.packed) {
            *byte = chunk
                .iter()
                .enumerate()
                .fold(0, |bits, (i, x)| bits | ((x > &cut) as u8) << i);
        }
        Some(self.packed.as_ptr())
    }
}
#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn compact() -> *const u8 {
    wasm::B.with(|b| {
        let mut b = b.borrow_mut();
        b.compact();
        b.packed.as_ptr()
    })
}
#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn fast(ptr: *const u8, n: usize) -> *const u8 {
    let (lang, code) = std::str::from_utf8(std::slice::from_raw_parts(ptr, n))
        .unwrap()
        .split_once('\n')
        .unwrap();
    wasm::B.with(|b| {
        b.borrow_mut()
            .bitmap(lang, code)
            .unwrap_or(std::ptr::null())
    })
}
#[cfg(not(target_arch = "wasm32"))]
fn main() {
    use std::{
        io::{Read, Seek, Write},
        process::{Command, Stdio},
        time::Instant,
    };
    let args: Vec<_> = std::env::args().collect();
    let lang = &args[5];
    let mut f = std::fs::File::open(&args[1]).unwrap();
    let mut b = Bench::default();
    let mut buf = vec![0; BLOCK];
    let mut times = vec![];
    for stage in 0..=1 {
        let t = Instant::now();
        f.rewind().unwrap();
        b.begin(stage);
        loop {
            let n = f.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            b.feed(stage, &buf[..n]);
        }
        times.push(t.elapsed().as_secs_f64() * 1000.);
    }
    let t = Instant::now();
    if args[6] == "fast" {
        times.push(0.);
        b.bitmap(lang, &args[7]).expect("not a supported predicate");
        times.push(t.elapsed().as_secs_f64() * 1000.);
        println!("{:?}", times);
        std::io::stdout().write_all(&b.packed).unwrap();
        return;
    }
    b.compact();
    times.push(t.elapsed().as_secs_f64() * 1000.);
    let t = Instant::now();
    let mut replies = Vec::new();
    let (mut count, max, target) = match lang.as_str() {
        "lua" if args[6] == "reuse" => (200000, 250000, 1100.),
        _ if args[6] == "reuse" => (N, N, 8000.),
        "lua" => (24000usize, 60000, 1150.),
        "python" | "ruby" | "php" => (160000, 250000, 8200.),
        _ => (125000, 250000, 1050.),
    };
    let mut i = 0;
    while i < N {
        let budget = if args[6] == "reuse" {
            2 * 1024 * 1024
        } else {
            1024 * 1024
        };
        let end = (i + count.min(budget / 4)).min(N);
        let start = Instant::now();
        let mut request = args[4].clone();
        request.push('[');
        for (j, part) in b.packed[i * 2..end * 2].chunks(GROUP * 2).enumerate() {
            if j > 0 {
                request.push(',')
            }
            request.push_str("\\\"");
            for u in part.chunks_exact(2) {
                request.push(char::from_u32(u16::from_le_bytes([u[0], u[1]]) as u32).unwrap());
            }
            request.push_str("\\\"");
        }
        request.push_str("]\"}");
        let mut child = Command::new(&args[2])
            .arg("--super-toolbox-mcp-quickjs")
            .env_clear()
            .env("SUPER_TOOLBOX_MCP_QUICKJS_WORKER", "1")
            .env("SUPER_TOOLBOX_WASI_DIR", &args[3])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(request.as_bytes())
            .unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success());
        let ms = start.elapsed().as_secs_f64() * 1000.;
        if out.stdout.starts_with(b"ready\n{\"error\"") {
            let err = String::from_utf8_lossy(&out.stdout);
            if err.contains("超时") && count > 4096 {
                count /= 2;
                continue;
            }
            panic!("{}", err)
        }
        replies.extend_from_slice(&out.stdout);
        replies.push(10);
        count = ((count as f64 * target / ms.max(1.)) as usize)
            .clamp(4096, max)
            .min(count * 2);
        i = end;
    }
    times.push(t.elapsed().as_secs_f64() * 1000.);
    println!("{:?}", times);
    std::io::stdout().write_all(&replies).unwrap();
    std::hint::black_box(&b);
}
