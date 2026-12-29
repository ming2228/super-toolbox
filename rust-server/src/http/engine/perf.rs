// Opt-in only. Never include a script, request, URL, identifier or response.
use std::{cell::Cell, rc::Rc, sync::OnceLock, time::Instant};
#[derive(Default)]
pub(super) struct Stats {
    pub trace: Trace,
    pub paused: Rc<Cell<std::time::Duration>>,
    pub reused: bool,
    pub init: u128,
    pub context: u128,
    pub bundle: u128,
    pub gc: u128,
    pub heap: i64,
    pub bridge: u128,
}
pub(super) type Trace = Rc<Metrics>;
#[derive(Default)]
pub(super) struct Metrics {
    pub enabled: bool,
    pub hits: Cell<u32>,
    pub misses: Cell<u32>,
    pub compile: Cell<u128>,
    pub script: Cell<u128>,
    pub network: Cell<u128>,
    pub read: Cell<bool>,
    pub fault: Cell<bool>,
}
impl Metrics {
    pub fn timer(&self) -> Option<Instant> {
        self.enabled.then(Instant::now)
    }
    pub fn lookup(&self, hit: bool) {
        let n = if hit { &self.hits } else { &self.misses };
        n.set(n.get() + 1);
    }
    pub fn compiled(&self, start: Option<Instant>) {
        self.compile.set(self.compile.get() + elapsed(start));
    }
}
pub(super) fn elapsed(start: Option<Instant>) -> u128 {
    start.map_or(0, |s| s.elapsed().as_micros())
}
impl Stats {
    pub fn new() -> Self {
        static ON: OnceLock<bool> = OnceLock::new();
        let enabled = *ON
            .get_or_init(|| std::env::var("SUPER_TOOLBOX_HTTP_SCRIPT_PERF").as_deref() == Ok("1"));
        Self {
            trace: Rc::new(Metrics {
                enabled,
                ..Default::default()
            }),
            ..Self::default()
        }
    }
    pub fn timer(&self) -> Option<Instant> {
        self.trace.timer()
    }
    pub fn finish(&self, ok: bool) {
        let m = &self.trace;
        if m.enabled {
            eprintln!("http-script ok={ok} reused={} init_us={} bridge_us={} context_us={} bundle_us={} hits={} misses={} compile_us={} script_wall_us={} network_us={} body_read={} gc_us={} heap_bytes={}",
            self.reused,self.init,self.bridge,self.context,self.bundle,m.hits.get(),m.misses.get(),m.compile.get(),m.script.get(),m.network.get(),m.read.get(),self.gc,self.heap);
        }
    }
}
