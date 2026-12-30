impl Bench {
    fn project(&mut self) {
        assert_eq!(self.values.len(), N);
        self.packed.reserve_exact(6 * N);
        for &v in &self.values {
            let c = (v * 100.).round() as u32;
            assert!(c < 100000);
            let digit = |d: u32| b'0' + ((c / d) % 10) as u8;
            self.packed.extend([
                digit(10000),
                digit(1000),
                digit(100),
                b'.',
                digit(10),
                digit(1),
            ]);
        }
    }
}
#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn project() -> *const u8 {
    wasm::B.with(|b| {
        let mut s = b.borrow_mut();
        s.project();
        s.packed.as_ptr()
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
    b.project();
    times.push(t.elapsed().as_secs_f64() * 1000.);
    let t = Instant::now();
    let mut replies = Vec::new();
    for batch in b.packed.chunks(args[5].parse::<usize>().unwrap() * 6) {
        let mut child = Command::new(&args[2])
            .arg("--super-toolbox-mcp-quickjs")
            .env_clear()
            .env("SUPER_TOOLBOX_MCP_QUICKJS_WORKER", "1")
            .env("SUPER_TOOLBOX_WASI_DIR", &args[3])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(args[4].as_bytes()).unwrap();
        stdin.write_all(batch).unwrap();
        stdin.write_all(b"\\\"\"}").unwrap();
        drop(stdin);
        let out = child.wait_with_output().unwrap();
        replies.extend_from_slice(&out.stdout);
        replies.push(10);
    }
    times.push(t.elapsed().as_secs_f64() * 1000.);
    std::io::stdout()
        .write_all(format!("{:?}\n", times).as_bytes())
        .unwrap();
    std::io::stdout().write_all(&replies).unwrap();
    std::hint::black_box(&b);
}
