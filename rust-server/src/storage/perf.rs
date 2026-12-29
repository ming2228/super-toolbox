// One synchronous dispatcher per OS thread. Never retain paths, SQL or payloads.
use serde_json::Value;
use std::{
    cell::Cell,
    sync::OnceLock,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Default)]
struct Sample {
    crypto: Duration,
    sql: Duration,
    calls: usize,
    vm: Duration,
    json: Duration,
    input: usize,
    output: usize,
    transaction: Duration,
    outcomes: Outcomes,
}
thread_local! { static ACTIVE: Cell<Option<Sample>> = const {Cell::new(None)}; }

pub(super) fn enqueue() -> Option<Instant> {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    (*ENABLED.get_or_init(|| std::env::var("SUPER_TOOLBOX_STORAGE_PERF").as_deref() == Ok("1")))
        .then(Instant::now)
}

pub(super) fn timer() -> Option<Instant> {
    ACTIVE.get().map(|_| Instant::now())
}

fn record(start: Option<Instant>, update: impl FnOnce(&mut Sample, Duration)) {
    if let Some(start) = start {
        ACTIVE.set(ACTIVE.get().map(|mut sample| {
            update(&mut sample, start.elapsed());
            sample
        }));
    }
}

pub(super) fn crypto(start: Option<Instant>) {
    record(start, |s, d| s.crypto += d);
}
pub(super) fn sql(start: Option<Instant>) {
    record(start, |s, d| {
        s.sql += d;
        s.calls += 1;
    })
}
pub(super) fn encode(start: Option<Instant>, bytes: usize) {
    record(start, |s, d| {
        s.json += d;
        s.input = bytes;
    })
}
pub(super) fn decode(start: Option<Instant>, bytes: usize) {
    record(start, |s, d| {
        s.json += d;
        s.output = bytes;
    })
}
pub(super) fn vm(start: Option<Instant>) {
    record(start, |s, d| s.vm = d)
}

#[derive(Clone, Copy, Default)]
struct Outcomes {
    commit: Duration,
    rollback: Duration,
    commit_failures: usize,
    rollback_failures: usize,
}

impl std::fmt::Display for Outcomes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "commit_us={} rollback_us={} commit_failures={} rollback_failures={}",
            self.commit.as_micros(),
            self.rollback.as_micros(),
            self.commit_failures,
            self.rollback_failures
        )
    }
}

pub(super) fn commit(start: Option<Instant>, success: bool) {
    record(start, |s, d| {
        s.outcomes.commit += d;
        s.outcomes.commit_failures += usize::from(!success);
    })
}

pub(super) fn rollback(start: Option<Instant>, success: bool) {
    record(start, |s, d| {
        s.outcomes.rollback += d;
        s.outcomes.rollback_failures += usize::from(!success);
    })
}

pub(super) struct Transaction(pub Option<Instant>);
impl Drop for Transaction {
    fn drop(&mut self) {
        record(self.0, |s, d| s.transaction = d)
    }
}

fn category(request: &Value) -> &'static str {
    match request["path"].as_str().and_then(|p| p.split('/').next()) {
        Some("redis") => "redis",
        Some("git") => "git",
        Some("dataShare") => "backup",
        Some("httpClient") => "http",
        Some("databaseManager") => "database",
        _ if request["op"] == "resume" => "resume",
        _ => "other",
    }
}

// Fixed, non-overlapping windows, so computing quantiles never scans a growing log.
#[derive(Default)]
pub(super) struct Window {
    totals: Vec<u128>,
    waits: Vec<u128>,
    outcomes: Outcomes,
    crypto: Duration,
    sql: Duration,
    calls: usize,
}

impl Window {
    // Nearest rank: ceil(128 * 0.99) = 127.
    fn wait_p99_us(&mut self) -> u128 {
        *self.waits.select_nth_unstable(126).1
    }

    pub fn begin(
        &self,
        queued: Option<Instant>,
        input: &Value,
    ) -> Option<(Instant, Duration, &'static str)> {
        let queued = queued?;
        ACTIVE.set(Some(Sample::default()));
        Some((queued, queued.elapsed(), category(input)))
    }
    pub fn finish(
        &mut self,
        start: Option<(Instant, Duration, &str)>,
        backlog: usize,
        heap: impl FnOnce() -> usize,
    ) {
        let Some((start, wait, area)) = start else {
            return;
        };
        let sample = ACTIVE.take().unwrap_or_default();
        let total = start.elapsed();
        let thread = std::thread::current();
        let worker = thread.name().unwrap_or("storage");
        if total >= Duration::from_millis(100) {
            eprintln!(
                "storage-perf worker={worker} area={area} total_us={} wait_us={} pending={backlog} sql_calls={} sql_us={} vm_excl_sql_us={} json_us={} tx_span_us={} in_bytes={} out_bytes={} heap_after_bytes={} {}",
                total.as_micros(),
                wait.as_micros(),
                sample.calls,
                sample.sql.as_micros(),
                sample.vm.saturating_sub(sample.sql).as_micros(),
                sample.json.as_micros(),
                sample.transaction.as_micros(),
                sample.input,
                sample.output,
                heap(),
                sample.outcomes
            );
        }
        self.crypto += sample.crypto;
        self.sql += sample.sql;
        self.calls += sample.calls;
        self.outcomes.commit += sample.outcomes.commit;
        self.outcomes.rollback += sample.outcomes.rollback;
        self.outcomes.commit_failures += sample.outcomes.commit_failures;
        self.outcomes.rollback_failures += sample.outcomes.rollback_failures;
        self.waits.push(wait.as_micros());
        self.totals.push(total.as_micros());
        if self.totals.len() == 128 {
            self.totals.sort_unstable();
            let wait_p99 = self.wait_p99_us();
            eprintln!(
                "storage-perf worker={worker} n=128 p50_us={} p95_us={} p99_us={} crypto_us={} sql_us={} sql_calls={} wait_p99_us={} {}",
                self.totals[63],
                self.totals[121],
                self.totals[126],
                self.crypto.as_micros(),
                self.sql.as_micros(),
                self.calls,
                wait_p99,
                self.outcomes
            );
            self.crypto = Duration::ZERO;
            self.sql = Duration::ZERO;
            self.calls = 0;
            self.outcomes = Outcomes::default();
            self.waits.clear();
            self.totals.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_p99_excludes_one_outlier() {
        let mut w = Window::default();
        w.waits.extend((1..=128).rev());
        assert_eq!(w.wait_p99_us(), 127);
    }

    #[test]
    fn outcomes_accumulate_and_reset_with_queue_waits() {
        let mut w = Window::default();
        let start = Instant::now();
        for i in 1..=128 {
            let mut t = w.begin(Some(start), &Value::Null).unwrap();
            t.1 = Duration::from_micros(i);
            let earlier = Some(start - Duration::from_millis(1));
            commit(earlier, true);
            commit(earlier, false);
            rollback(earlier, false);
            let sample = ACTIVE.get().unwrap();
            assert_eq!(sample.outcomes.commit_failures, 1);
            assert_eq!(sample.outcomes.rollback_failures, 1);
            w.finish(Some(t), 0, || 0);
            if i < 128 {
                assert_eq!(w.waits.last(), Some(&u128::from(i)));
                assert_eq!(w.outcomes.commit_failures, i as usize);
                assert_eq!(w.outcomes.rollback_failures, i as usize);
                assert!(w.outcomes.commit >= Duration::from_millis(i * 2));
                assert!(w.outcomes.rollback >= Duration::from_millis(i));
            }
        }
        assert!(w.waits.is_empty());
        assert_eq!(
            w.outcomes.to_string(),
            "commit_us=0 rollback_us=0 commit_failures=0 rollback_failures=0"
        );
    }

    #[test]
    fn samples_reset_and_categories_are_bounded() {
        let mut w = Window::default();
        let request = serde_json::json!({"path":"redis/connections/private-id"});
        assert_eq!(category(&request), "redis");
        assert_eq!(category(&serde_json::json!({"path":"private-id"})), "other");
        assert!(w.begin(None, &request).is_none());
        assert!(timer().is_none());
        for _ in 0..129 {
            let t = w.begin(Some(Instant::now()), &request);
            sql(timer());
            assert_eq!(ACTIVE.get().unwrap().calls, 1);
            w.finish(t, 0, || 0);
            assert!(timer().is_none());
        }
        assert_eq!(w.totals.len(), 1);
    }
}
