use super::super::catalog;
use crate::background::async_command;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{process::Command, time::timeout};

const BACKENDS: [&str; 4] = ["metal", "cuda", "vulkan", "cpu"];

fn executable(root: &Path, backend: &str) -> PathBuf {
    root.join("runtimes").join(backend).join(if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    })
}

fn command(root: &Path, backend: &str) -> Command {
    let path = executable(root, backend);
    let mut cmd = async_command(&path);
    cmd.kill_on_drop(true).current_dir(path.parent().unwrap());
    #[cfg(target_os = "linux")]
    cmd.env("LD_LIBRARY_PATH", path.parent().unwrap());
    // Inherited server options could enable remote endpoints or change the selected model.
    for (name, _) in std::env::vars_os() {
        if name
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("LLAMA_")
        {
            cmd.env_remove(name);
        }
    }
    cmd
}

#[derive(Debug)]
pub(super) struct Device {
    backend: &'static str,
    key: String,
    name: String,
    free: u64,
    total: u64,
}

impl Device {
    fn parse(backend: &'static str, line: &str) -> Option<Self> {
        let (key, rest) = line.trim().split_once(": ")?;
        if key.is_empty() || key.contains([',', ' ']) || key.eq_ignore_ascii_case("cpu") {
            return None;
        }
        let (name, memory) = rest.rsplit_once(" (")?;
        let (total, free) = memory.strip_suffix(" MiB free)")?.split_once(" MiB, ")?;
        Some(Self {
            backend,
            key: key.into(),
            name: name.into(),
            free: free.parse().ok()?,
            total: total.parse().ok()?,
        })
    }

    fn id(&self) -> String {
        format!("{}:{}", self.backend, self.key)
    }

    pub(super) fn describe(&self) -> Value {
        json!({"id":self.id(),"name":format!("{} ({})",self.name,self.backend),
            "freeMB":self.free,"totalMB":self.total})
    }
}

pub(super) async fn probe(root: &Path, selected: &str) -> Vec<Device> {
    let mut result = Vec::new();
    for backend in BACKENDS {
        if backend == "cpu"
            || (selected != "auto" && backend != selected)
            || !catalog::ready(root, backend)
        {
            continue;
        }
        let mut cmd = command(root, backend);
        if let Ok(Ok(out)) =
            timeout(Duration::from_secs(12), cmd.arg("--list-devices").output()).await
        {
            if out.status.success() {
                result.extend(
                    String::from_utf8_lossy(&out.stdout)
                        .lines()
                        .filter_map(|line| Device::parse(backend, line)),
                );
            }
        }
    }
    result
}

#[derive(Debug)]
pub(super) struct Placement {
    backend: &'static str,
    keys: String,
    pub(super) label: String,
    pub(super) free_mb: Option<u64>,
}

impl Placement {
    #[cfg(test)]
    pub(super) fn test_gpu(key: &str, free_mb: u64) -> Self {
        Self {
            backend: "cuda",
            keys: key.into(),
            label: key.into(),
            free_mb: Some(free_mb),
        }
    }

    pub(super) fn cards(&self) -> Vec<String> {
        if self.keys == "none" {
            return vec![];
        }
        self.keys
            .split(',')
            .map(|key| format!("{}:{key}", self.backend))
            .collect()
    }

    pub(super) fn command(&self, root: &Path, layers: Option<u64>) -> Command {
        let mut cmd = command(root, self.backend);
        cmd.args(["--device", &self.keys]);
        if self.keys == "none" {
            cmd.args(["--gpu-layers", "0", "--no-mmproj-offload"]);
        } else {
            cmd.args(["--split-mode", "layer"]);
            if let Some(count) = layers {
                cmd.arg("--gpu-layers").arg(count.to_string());
            } else {
                cmd.args(["--fit", "on"]);
            }
        }
        cmd
    }
}

fn gpu_choices(devices: &[Device], requested: &str, needed_mb: u64) -> Vec<Placement> {
    let mut choices = Vec::new();
    // A backend can expose the same physical GPU as another. Split only within one backend.
    for backend in BACKENDS {
        let mut cards: Vec<_> = devices.iter().filter(|d| d.backend == backend).collect();
        cards.sort_by_key(|d| {
            (
                d.free < needed_mb,
                d.name.starts_with("Intel(R) Graphics") || d.name.starts_with("Intel(R) UHD"),
                std::cmp::Reverse(d.free),
            )
        });
        let Some(best) = cards.first() else { continue };
        if cards.len() > 1
            && (requested == "multi" || (requested == "auto" && best.free < needed_mb))
        {
            choices.push(Placement {
                backend,
                free_mb: Some(cards.iter().map(|card| card.free).sum()),
                keys: cards
                    .iter()
                    .map(|d| d.key.as_str())
                    .collect::<Vec<_>>()
                    .join(","),
                label: format!(
                    "{backend} · {}",
                    cards
                        .iter()
                        .map(|d| d.name.as_str())
                        .collect::<Vec<_>>()
                        .join(" + ")
                ),
            });
        }
        for card in cards {
            if requested == "auto" || requested == card.id() {
                choices.push(Placement {
                    backend,
                    free_mb: Some(card.free),
                    keys: card.key.clone(),
                    label: format!("{backend} · {}", card.name),
                });
            }
        }
    }
    choices
}

pub(super) async fn placements(
    root: &Path,
    selected: &str,
    requested: &str,
    needed_mb: u64,
) -> Result<Vec<Placement>, String> {
    let mut choices = if requested == "cpu" {
        Vec::new()
    } else {
        gpu_choices(&probe(root, selected).await, requested, needed_mb)
    };
    if matches!(requested, "auto" | "cpu") {
        for backend in ["cpu", "metal", "vulkan", "cuda"] {
            if (selected == "auto" || requested == "cpu" || backend == selected)
                && catalog::ready(root, backend)
            {
                choices.push(Placement {
                    backend,
                    free_mb: None,
                    keys: "none".into(),
                    label: "CPU".into(),
                });
            }
        }
    }
    if choices.is_empty() {
        return Err(match requested {
            "auto" | "cpu" => "请先安装推理引擎",
            "multi" => "当前引擎未检测到两张可用显卡",
            _ => "所选显卡不可用，请重新选择",
        }
        .into());
    }
    Ok(choices)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_gpu_or_split_only_within_a_backend() {
        let devices = [
            Device::parse("cuda", "  CUDA0: GPU A (4096 MiB, 512 MiB free)").unwrap(),
            Device::parse("cuda", "  CUDA1: GPU B (4096 MiB, 3072 MiB free)").unwrap(),
            Device::parse("vulkan", "Vulkan0: GPU A (4096 MiB, 512 MiB free)").unwrap(),
        ];
        assert_eq!(gpu_choices(&devices, "auto", 2000)[0].keys, "CUDA1");
        assert_eq!(gpu_choices(&devices, "auto", 5000)[0].keys, "CUDA1,CUDA0");
        assert_eq!(gpu_choices(&devices, "multi", 2000).len(), 1);
        assert_eq!(gpu_choices(&devices, "cuda:CUDA0", 2000)[0].keys, "CUDA0");
        assert!(gpu_choices(&devices, "cuda:CUDA2", 2000).is_empty());
    }
}
