//! The wheel clock, display frames and overlap matching must not wait for
//! each other. A slow webview can skip display frames without losing seams.
use super::{stitch::Stitch, CaptureError, LiveCapture};
use axum::body::Bytes;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Condvar, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
type Window = tauri::WebviewWindow<tauri::DynRuntime>;
const TICK: Duration = Duration::from_millis(16);
const IDLE: Duration = Duration::from_millis(850);

fn merge_motion(pending: i32, delta: i32) -> i32 {
    // Reversing a gesture cancels the unplayed tail of the previous one.
    if pending.signum() != delta.signum() {
        delta
    } else {
        pending + delta
    }
    .clamp(-360, 360)
}

#[derive(Default)]
struct Motion {
    target: (i32, i32),
    auto: bool,
    pending: i32,
}

impl Motion {
    fn advance(&mut self, speed: i32) -> i32 {
        if self.auto {
            return speed;
        }
        let distance = self.pending.abs();
        let step = self.pending.signum() * ((distance + 3) / 4).min(speed * 3);
        self.pending -= step;
        step
    }
    fn pause(&mut self) {
        self.auto = false;
        self.pending = 0;
    }
}

struct State {
    frame: Option<Bytes>,
    height: u32,
    prepended: bool,
    motion: Motion,
    direction: i32,
    last_request: Instant,
    last_progress: Instant,
    last_wheel: Option<Instant>,
    notice: &'static str,
    error: Option<String>,
}

struct Shared {
    state: Mutex<State>,
    ready: Condvar,
    stop: AtomicBool,
    stitch: Mutex<Stitch>,
}
impl Shared {
    fn fail(&self, error: String) {
        let mut s = self.state.lock().unwrap();
        s.motion.pause();
        s.error = Some(error);
        self.stop.store(true, Ordering::Release);
        self.ready.notify_all();
    }
    fn running(&self) -> bool {
        !self.stop.load(Ordering::Acquire)
    }

    fn deliver(&self, device: &LiveCapture, speed: i32) {
        #[cfg(target_os = "macos")]
        let mut last_sent = None::<Instant>;
        while self.running() {
            let start = Instant::now();
            let (delta, (x, y)) = {
                let mut s = self.state.lock().unwrap();
                if s.last_request.elapsed() > Duration::from_secs(4) {
                    drop(s);
                    self.fail("实时预览已断开，请结束编辑或重新截图".into());
                    return;
                }
                if s.last_progress.elapsed() > IDLE && s.last_wheel.is_some() {
                    if s.notice.is_empty()
                        && (s.motion.auto || s.last_wheel.is_some_and(|at| at > s.last_progress))
                    {
                        s.notice = if s.direction < 0 { "top" } else { "still" };
                    }
                    s.motion.pause();
                    s.last_wheel = None;
                }
                let delta = s.motion.advance(speed);
                if delta != 0 {
                    s.direction = delta.signum();
                    s.last_wheel = Some(start);
                    #[cfg(windows)]
                    self.ready.notify_all();
                }
                (delta, s.motion.target)
            };
            if delta != 0 && self.running() {
                #[cfg(target_os = "macos")]
                let sent = device.wheel(x, y, delta, &self.stop);
                #[cfg(windows)]
                let sent = device.wheel(x, y, delta);
                if let Err(e) = sent {
                    self.fail(e.message().to_owned());
                    return;
                }
            }
            #[cfg(target_os = "macos")]
            if delta != 0 {
                last_sent = Some(Instant::now());
            } else if last_sent.is_some_and(|at| at.elapsed() > Duration::from_millis(80)) {
                device.idle();
                last_sent = None;
            }
            thread::sleep(TICK.saturating_sub(start.elapsed()));
        }
    }

    fn capture(&self, device: &LiveCapture, tx: mpsc::SyncSender<(Bytes, i32)>, size: usize) {
        let mut last = None::<Instant>;
        let mut pending = None;
        while self.running() {
            // Keep refreshing an idle viewport at a lower rate. Only frames
            // following wheel input are offered to the stitcher.
            #[cfg(windows)]
            {
                let s = self.state.lock().unwrap();
                if s.last_wheel.is_none() && pending.is_none() && self.running() {
                    drop(
                        self.ready
                            .wait_timeout(s, Duration::from_millis(120))
                            .unwrap(),
                    );
                }
                if !self.running() {
                    break;
                }
            }
            match device.next() {
                Err(e) => {
                    self.fail(e.message().to_owned());
                    return;
                }
                Ok(Some(bytes)) if bytes.len() != size => {
                    self.fail("显示器尺寸发生变化，请重新截图".into());
                    return;
                }
                Ok(Some(bytes)) => {
                    let frame = Bytes::from(bytes);
                    let mut s = self.state.lock().unwrap();
                    s.frame = Some(frame.clone());
                    if s.last_wheel.is_some() {
                        pending = Some((frame, s.direction));
                    }
                    self.ready.notify_all();
                }
                Ok(None) => {}
            }
            // Keep the last frame of a burst even if no new frame follows.
            if last.is_none_or(|t| t.elapsed() >= Duration::from_millis(65)) {
                if let Some(frame) = pending.take() {
                    match tx.try_send(frame) {
                        Ok(()) => last = Some(Instant::now()),
                        Err(mpsc::TrySendError::Full(f)) => pending = Some(f),
                        Err(_) => return,
                    }
                }
            }
        }
        if let Some(frame) = pending {
            let _ = tx.send(frame);
        }
    }

    fn assemble(&self, rx: mpsc::Receiver<(Bytes, i32)>) {
        let mut missed = 0;
        let mut last_miss = None::<Instant>;
        while let Ok((frame, direction)) = rx.recv() {
            let mut image = self.stitch.lock().unwrap();
            let mut s = match image.push_directed(&frame, direction) {
                Ok(0) => continue,
                Ok(delta) => {
                    missed = 0;
                    let mut s = self.state.lock().unwrap();
                    if image.height() > s.height {
                        s.prepended = delta < 0;
                        s.height = image.height();
                    }
                    s.last_progress = Instant::now();
                    s.notice = "";
                    s
                }
                Err(message) => {
                    if message.contains("过大") {
                        drop(image);
                        self.fail(message);
                        continue;
                    }
                    let mut s = self.state.lock().unwrap();
                    // A hover animation or fading scrollbar can change the last
                    // still frame. It must not count against the next gesture.
                    if s.last_wheel.is_none_or(|at| at <= s.last_progress) {
                        continue;
                    }
                    if last_miss.is_none_or(|at| at.elapsed() > Duration::from_millis(260)) {
                        missed = 0;
                    }
                    last_miss = Some(Instant::now());
                    missed += 1;
                    if missed >= 3 && s.last_progress.elapsed() > Duration::from_millis(180) {
                        s.motion.pause();
                        s.notice = "overlap";
                    }
                    s
                }
            };
            if s.notice == "overlap" {
                s.last_wheel = None;
            }
            self.ready.notify_all();
        }
    }
}

pub struct Live {
    shared: Arc<Shared>,
    device: std::sync::Weak<LiveCapture>,
    width: u32,
    pub region: [u32; 4],
    finished: Mutex<mpsc::Receiver<()>>,
}

impl Drop for Live {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Live {
    pub fn stop(&self) {
        self.shared.stop.store(true, Ordering::Release);
        self.shared.ready.notify_all();
    }

    pub fn start(
        window: &Window,
        origin: (i32, i32),
        scale: f64,
        region: [u32; 4],
        #[cfg(target_os = "macos")] menu: super::MenuBar,
    ) -> Result<Self, CaptureError> {
        let [_, _, width, height] = region;
        let size = width as usize * height as usize * 4;
        let device = Arc::new(LiveCapture::start(
            window,
            origin,
            scale,
            region,
            #[cfg(target_os = "macos")]
            menu,
        )?);
        let start = Instant::now();
        let first = loop {
            if let Some(data) = device.next()? {
                if data.len() != size {
                    return Err("实时截图尺寸不匹配".into());
                }
                break data;
            }
            if start.elapsed() > Duration::from_secs(2) {
                return Err("实时截图启动超时".into());
            }
        };
        let now = Instant::now();
        let state = State {
            frame: Some(Bytes::from(first.clone())),
            height,
            prepended: false,
            motion: Motion::default(),
            direction: 1,
            last_request: now,
            last_progress: now,
            last_wheel: None,
            notice: "",
            error: None,
        };
        let shared = Arc::new(Shared {
            state: Mutex::new(state),
            ready: Condvar::new(),
            stop: AtomicBool::new(false),
            stitch: Mutex::new(Stitch::new(width, height, first)),
        });
        let speed = (height as f64 / scale / 60.).round().clamp(2., 7.) as i32;
        let (tx, rx) = mpsc::sync_channel(2);
        let (done, finished) = mpsc::channel();
        let capture = shared.clone();
        let source = device.clone();
        thread::spawn(move || capture.capture(&source, tx, size));
        let weak = Arc::downgrade(&device);
        let driver = shared.clone();
        thread::spawn(move || driver.deliver(&device, speed));
        let stitch = shared.clone();
        thread::spawn(move || {
            stitch.assemble(rx);
            let _ = done.send(());
        });
        Ok(Self {
            shared,
            device: weak,
            width,
            region,
            finished: Mutex::new(finished),
        })
    }

    pub fn input(&self, target: (i32, i32), delta: i32, auto: bool) -> Result<(), String> {
        let mut s = self.shared.state.lock().unwrap();
        if let Some(e) = &s.error {
            return Err(e.clone());
        }
        if !self.shared.running() {
            return Err("实时截图已结束".into());
        }
        if s.last_wheel.is_none()
            || s.last_wheel
                .is_some_and(|t| t.elapsed() > Duration::from_millis(300))
        {
            s.last_progress = Instant::now();
        }
        s.notice = "";
        s.motion.target = target;
        s.motion.auto = auto;
        s.motion.pending = merge_motion(s.motion.pending, delta);
        Ok(())
    }

    pub fn view(&self) -> Result<(Option<Bytes>, u32, &'static str, bool), String> {
        let mut s = self.shared.state.lock().unwrap();
        s.last_request = Instant::now();
        if s.frame.is_none() && self.shared.running() {
            s = self
                .shared
                .ready
                .wait_timeout(s, Duration::from_millis(65))
                .unwrap()
                .0;
        }
        if let Some(e) = &s.error {
            return Err(e.clone());
        }
        let notice = std::mem::take(&mut s.notice);
        Ok((s.frame.take(), s.height, notice, s.prepended))
    }

    pub fn background(&self, screen: [u32; 2]) -> Result<Option<(Vec<u8>, u32, u32)>, String> {
        let Some(device) = self.device.upgrade() else {
            return Ok(None);
        };
        let [w, h] = screen;
        #[cfg(target_os = "macos")]
        let pixels = match device
            .background(w, h)
            .map_err(|e| e.message().to_string())?
        {
            Some(pixels) => pixels,
            None => return Ok(None),
        };
        #[cfg(windows)]
        let pixels = {
            let source = device.background().map_err(|e| e.message().to_string())?;
            if source.len() != w as usize * h as usize * 4 {
                return Err("显示器尺寸变化，请重新截图".into());
            }
            source
        };
        Ok(Some((pixels, w, h)))
    }

    pub fn preview(&self) -> (Vec<u8>, u32, u32) {
        let image = self.shared.stitch.lock().unwrap();
        let w = self.width.min(180);
        let h = (image.height() * w / self.width).max(1);
        let data = image.pixels();
        let mut thumb = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            let row = (y * self.width / w) * self.width;
            for x in 0..w {
                let i = ((row + x * self.width / w) * 4) as usize;
                thumb.extend_from_slice(&data[i..i + 4]);
            }
        }
        (thumb, w, h)
    }

    pub fn finish(&self) -> Result<(Vec<u8>, u32, u32), String> {
        self.shared.state.lock().unwrap().motion.pause();
        // Allow the target's final animation and the capture queue to drain.
        if self.shared.running() {
            thread::sleep(Duration::from_millis(260));
        }
        self.stop();
        self.finished
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| "停止采集超时，请重新截图")?;
        let image = self.shared.stitch.lock().unwrap();
        Ok((image.pixels().to_vec(), self.width, image.height()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reverse_cancels_queued_input_and_keeps_the_signed_distance() {
        assert_eq!(merge_motion(80, -41), -41);
        assert_eq!(merge_motion(-250, -250), -360);
        assert_eq!(merge_motion(-250, 0), 0);
        let mut motion = Motion {
            pending: -120,
            ..Default::default()
        };
        assert_eq!((0..40).map(|_| motion.advance(5)).sum::<i32>(), -120);
    }
    #[test]
    fn wheel_distance_is_preserved_and_pause_discards_backlog() {
        let mut m = Motion {
            pending: 120,
            ..Default::default()
        };
        let mut total = 0;
        for _ in 0..40 {
            let step = m.advance(5);
            assert!(step <= 15);
            total += step;
        }
        assert_eq!(total, 120);
        m.auto = true;
        assert_eq!(m.advance(5), 5);
        m.pending = 120;
        m.pause();
        assert_eq!(m.advance(5), 0);
    }
}
