// Independent benchmark. Each row in the verification buffer contains
// 4 flags, a u32 numeric key, dictionary equality and two permutation entries.
#[allow(dead_code)]
mod index;
mod phase_expr;
mod phase_fields;
use phase_expr::{Expr, Value};
use phase_fields::Fields;
use std::cmp::Ordering;
const WIDTH: usize = 14;
const BLOCK: usize = 1 << 20;

fn compare(a: Value, b: Value, desc: bool) -> Ordering {
    let valid = |v: Value| match v {
        Value::Str(_) => true,
        Value::Num(n) => n.is_finite(),
        _ => false,
    };
    match (valid(a), valid(b)) {
        (false, false) => return Ordering::Equal,
        (false, true) => return Ordering::Greater,
        (true, false) => return Ordering::Less,
        _ => {}
    }
    let cmp = match (a, b) {
        (Value::Num(x), Value::Num(y)) => x.partial_cmp(&y).unwrap(),
        (Value::Str(x), Value::Str(y)) => x.cmp(y),
        (Value::Num(_), _) => Ordering::Less,
        _ => Ordering::Greater,
    };
    if desc {
        cmp.reverse()
    } else {
        cmp
    }
}
fn sorted(keys: &[Value], desc: bool) -> Vec<u32> {
    let mut ids: Vec<u32> = (0..keys.len() as u32).collect();
    ids.sort_unstable_by(|a, b| compare(keys[*a as usize], keys[*b as usize], desc).then(a.cmp(b)));
    ids
}

#[derive(Default)]
struct Job {
    fields: Fields,
    plans: Vec<Expr>,
    output: Vec<u8>,
}
impl Job {
    fn compile(&mut self, input: &str) {
        let mut parts = input.lines();
        let lang = parts.next().unwrap();
        self.plans = parts
            .map(|s| phase_expr::parse(lang, s).unwrap_or_else(|e| panic!("{lang}: {s}: {e}")))
            .collect();
        assert_eq!(self.plans.len(), 6);
        assert_eq!(self.fields.len(), 500000);
        self.output.resize(self.fields.len() * WIDTH, 0);
    }
    fn run(&mut self, step: usize) {
        let plan = &self.plans[step];
        if step < 4 {
            for (i, slot) in self.output.chunks_exact_mut(WIDTH).enumerate() {
                let Value::Bool(b) = plan.eval(&self.fields.row(i)) else {
                    panic!("expected boolean")
                };
                slot[0] |= (b as u8) << step;
            }
            return;
        }
        let keys: Vec<_> = (0..self.fields.len())
            .map(|i| plan.eval(&self.fields.row(i)))
            .collect();
        let order = sorted(&keys, false);
        for (i, slot) in self.output.chunks_exact_mut(WIDTH).enumerate() {
            if step == 4 {
                let Value::Num(k) = keys[i] else {
                    panic!("expected number")
                };
                assert_eq!(k, (k as u32) as f64);
                slot[1..5].copy_from_slice(&(k as u32).to_le_bytes());
                slot[6..10].copy_from_slice(&order[i].to_le_bytes());
            } else {
                slot[5] = (keys[i] == Value::Str("商品😀")) as u8;
                slot[10..14].copy_from_slice(&order[i].to_le_bytes());
            }
        }
    }
}
#[cfg(not(target_arch = "wasm32"))]
fn main() {
    use std::{
        io::{Read, Seek, Write},
        time::Instant,
    };
    let mut args = std::env::args().skip(1);
    let mut f = std::fs::File::open(args.next().unwrap()).unwrap();
    let mut job = Job::default();
    let mut buf = vec![0; BLOCK];
    let mut times = vec![];
    for stage in 0..2 {
        let t = Instant::now();
        f.rewind().unwrap();
        loop {
            let n = f.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            job.fields.feed(stage, &buf[..n]);
        }
        times.push(t.elapsed().as_secs_f64() * 1000.);
    }
    let t = Instant::now();
    job.compile(&args.next().unwrap());
    times.push(t.elapsed().as_secs_f64() * 1000.);
    for i in 0..6 {
        let t = Instant::now();
        job.run(i);
        times.push(t.elapsed().as_secs_f64() * 1000.);
    }
    println!("{times:?}");
    std::io::stdout().write_all(&job.output).unwrap();
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    thread_local! {static JOB:std::cell::RefCell<Job>=Default::default();}
    #[no_mangle]
    pub extern "C" fn input() -> *mut u8 {
        Box::leak(vec![0; BLOCK].into_boxed_slice()).as_mut_ptr()
    }
    #[no_mangle]
    pub unsafe extern "C" fn feed(stage: usize, p: *const u8, n: usize) {
        JOB.with(|job| {
            job.borrow_mut()
                .fields
                .feed(stage, std::slice::from_raw_parts(p, n))
        })
    }
    #[no_mangle]
    pub unsafe extern "C" fn compile(p: *const u8, n: usize) {
        JOB.with(|job| {
            job.borrow_mut()
                .compile(std::str::from_utf8(std::slice::from_raw_parts(p, n)).unwrap())
        })
    }
    #[no_mangle]
    pub extern "C" fn run(i: usize) {
        JOB.with(|job| job.borrow_mut().run(i))
    }
    #[no_mangle]
    pub extern "C" fn output() -> *const u8 {
        JOB.with(|job| job.borrow().output.as_ptr())
    }
    #[no_mangle]
    pub extern "C" fn size() -> usize {
        JOB.with(|job| job.borrow().output.len())
    }
}

#[test]
fn stable_and_invalid_last() {
    use Value::*;
    let keys = [
        Str("梨"),
        Bool(false),
        Str("苹果"),
        Str("梨"),
        Num(f64::NAN),
        Invalid,
        Str("A"),
    ];
    assert_eq!(sorted(&keys, false), [6, 0, 3, 2, 1, 4, 5]);
    assert_eq!(sorted(&keys, true), [2, 0, 3, 6, 1, 4, 5]);
    let nums = [Num(2.), Num(1.), Invalid, Num(2.), Num(f64::INFINITY)];
    assert_eq!(sorted(&nums, true), [0, 3, 1, 2, 4]);
    assert_eq!(sorted(&nums, false), [1, 0, 3, 2, 4]);
}
