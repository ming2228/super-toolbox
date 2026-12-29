//! Admission estimates are in MiB. Re-probe after each eviction: model files
//! can be memory mapped, so their size is not the amount actually freed.
use super::{
    devices::{self, Placement},
    pool, Config,
};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{Mutex, MutexGuard},
};

#[cfg(any(target_os = "linux", test))]
fn cgroup_available(limit: u64, current: u64, stat: &str) -> u64 {
    // memory.current includes the file cache. Only discount inactive files;
    // ignore inconsistent snapshots if usage changed between the two reads.
    let reclaimable = stat
        .lines()
        .find_map(|line| line.strip_prefix("inactive_file "))
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&bytes| bytes <= current)
        .unwrap_or(0);
    limit.saturating_sub(current - reclaimable)
}

#[cfg(target_os = "linux")]
async fn available() -> Option<u64> {
    let info = tokio::fs::read_to_string("/proc/meminfo").await.ok()?;
    let kb = info.lines().find_map(|s| s.strip_prefix("MemAvailable:"))?;
    let host = kb.split_whitespace().next()?.parse::<u64>().ok()? / 1024;
    let limit = tokio::fs::read_to_string("/sys/fs/cgroup/memory.max")
        .await
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok());
    if let Some(limit) = limit {
        if let Ok(current) = tokio::fs::read_to_string("/sys/fs/cgroup/memory.current").await {
            if let Ok(bytes) = current.trim().parse::<u64>() {
                let stat = tokio::fs::read_to_string("/sys/fs/cgroup/memory.stat")
                    .await
                    .unwrap_or_default();
                return Some(host.min(cgroup_available(limit, bytes, &stat) / 1024 / 1024));
            }
        }
    }
    Some(host)
}

#[cfg(any(target_os = "macos", test))]
fn mac_available(info: &str) -> Option<u64> {
    // Use the system's pressure estimate rather than just unused pages.
    // macOS can reclaim file cache and compress inactive memory.
    let total = info
        .split_once("The system has ")?
        .1
        .split_whitespace()
        .next()?
        .parse::<u64>()
        .ok()?;
    let percent = info
        .split_once("System-wide memory free percentage:")?
        .1
        .trim()
        .strip_suffix('%')?
        .parse::<u64>()
        .ok()?;
    (percent <= 100).then(|| total / 1024 / 1024 * percent / 100)
}

#[cfg(target_os = "macos")]
async fn available() -> Option<u64> {
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        crate::background::async_command("/usr/bin/memory_pressure")
            .arg("-Q")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    mac_available(std::str::from_utf8(&out.stdout).ok()?)
}

#[cfg(windows)]
async fn available() -> Option<u64> {
    #[repr(C)]
    #[derive(Default)]
    struct MemoryStatusEx {
        length: u32,
        load: u32,
        total_phys: u64,
        available_phys: u64,
        other: [u64; 5],
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(status: *mut MemoryStatusEx) -> i32;
    }
    let mut status = MemoryStatusEx {
        length: std::mem::size_of::<MemoryStatusEx>() as u32,
        ..Default::default()
    };
    // SAFETY: the initialized MEMORYSTATUSEX lives for the duration of the call.
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0)
        .then_some(status.available_phys / 1024 / 1024)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
async fn available() -> Option<u64> {
    None
}

// Concurrent cold starts may observe the same free memory before either
// process allocates its weights. Reserve only through launch, never inference.
struct Estimate {
    ram: u64,
    gpu: u64,
    cards: Vec<String>,
}
fn pending() -> MutexGuard<'static, BTreeMap<String, Estimate>> {
    static STARTING: Mutex<BTreeMap<String, Estimate>> = Mutex::new(BTreeMap::new());
    STARTING.lock().unwrap_or_else(|e| e.into_inner())
}
pub(super) struct Reservation(String);
impl Drop for Reservation {
    fn drop(&mut self) {
        pending().remove(&self.0);
    }
}

fn fits_gpu(p: &Placement, needed: u64, pending: &BTreeMap<String, Estimate>) -> bool {
    let Some(free) = p.free_mb else {
        return false;
    };
    let cards = p.cards();
    let reserved = pending
        .values()
        .filter(|e| e.cards.iter().any(|c| cards.contains(c)))
        .map(|e| e.gpu)
        .sum();
    free.saturating_sub(reserved) >= needed
}

// Empty card list denotes system pressure. A GPU shortfall can only be
// relieved by a process on one of the eligible cards.
fn pressure(
    free: Option<u64>,
    needed: u64,
    gpu: u64,
    choices: &[Placement],
    pending: &BTreeMap<String, Estimate>,
) -> Option<Vec<String>> {
    let reserved = pending.values().map(|e| e.ram).sum();
    if free.is_some_and(|mb| mb.saturating_sub(reserved) < needed) {
        return Some(Vec::new());
    }
    if choices.iter().any(|p| fits_gpu(p, gpu, pending)) {
        return None;
    }
    let cards: Vec<_> = choices.iter().flat_map(Placement::cards).collect();
    (!cards.is_empty()).then_some(cards)
}

pub(super) async fn prepare(
    root: &Path,
    config: &Config,
    needed: u64,
) -> Result<(Vec<Placement>, Reservation), String> {
    // Explicit partial offload must still work on cards smaller than the model.
    // Estimate only the requested layers, plus space for GPU working buffers.
    let gpu = match config.layers {
        Some(n) if n < 24 => 512 + (needed - 512) * n / 24,
        _ => needed,
    };
    let mut fallback = false;
    loop {
        let mut choices = devices::placements(root, &config.backend, &config.device, gpu).await?;
        let free = available().await;
        let cards = {
            // Check and reserve under one lock. Never hold it across a probe,
            // child shutdown, launch or inference.
            let mut pending = pending();
            if fallback {
                choices.retain(|p| p.free_mb.is_none());
            }
            if let Some(cards) = pressure(free, needed, gpu, &choices, &pending) {
                cards
            } else {
                choices.retain(|p| p.free_mb.is_none() || fits_gpu(p, gpu, &pending));
                if choices.is_empty() {
                    return Err("可用显存不足，请等待其他任务结束、减少 GPU 层数或改用 CPU".into());
                }
                let cards = choices.iter().flat_map(Placement::cards).collect();
                pending.insert(
                    config.id.clone(),
                    Estimate {
                        ram: needed,
                        gpu,
                        cards,
                    },
                );
                return Ok((choices, Reservation(config.id.clone())));
            }
        };
        if pool::reclaim(&cards).await? {
            continue;
        }
        if cards.is_empty() {
            return Err(format!(
                "可用内存不足，加载该模型预计需要 {needed} MiB，请等待其他任务结束或释放内存"
            ));
        }
        fallback = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pressure_accounts_for_concurrent_launches_and_rechecks_after_release() {
        let mut pending = BTreeMap::new();
        let choices = [Placement::test_gpu("CUDA0", 2048)];
        assert_eq!(pressure(Some(4096), 3000, 2000, &choices, &pending), None);
        pending.insert(
            "other".into(),
            Estimate {
                ram: 2048,
                gpu: 1024,
                cards: vec!["cuda:CUDA0".into()],
            },
        );
        assert_eq!(
            pressure(Some(4096), 3000, 2000, &choices, &pending),
            Some(Vec::new())
        );
        assert_eq!(
            pressure(Some(8192), 3000, 2000, &choices, &pending),
            Some(vec!["cuda:CUDA0".to_owned()])
        );
        let other_card = [Placement::test_gpu("CUDA1", 2048)];
        assert_eq!(
            pressure(Some(8192), 3000, 2000, &other_card, &pending),
            None
        );
        pending.clear();
        assert_eq!(pressure(Some(8192), 3000, 2000, &choices, &pending), None);
    }

    #[test]
    fn cgroup_discounts_only_valid_inactive_files() {
        let stat = "file 700\nactive_file 400\ninactive_file 300\ninactive_anon 100";
        assert_eq!(cgroup_available(1000, 900, stat), 400);
        assert_eq!(cgroup_available(1000, 1100, stat), 200);
        assert_eq!(cgroup_available(1000, 1500, stat), 0);
        for invalid in ["", "inactive_file invalid", "inactive_file 901"] {
            assert_eq!(cgroup_available(1000, 900, invalid), 100);
        }
    }

    #[test]
    fn mac_counts_reclaimable_memory() {
        let info = "The system has 17179869184 (1048576 pages with a page size of 16384).\nSystem-wide memory free percentage: 57%";
        assert_eq!(mac_available(info), Some(9338));
        assert_eq!(mac_available(""), None);
    }
}
