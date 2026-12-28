use serde::Deserialize;
use std::path::Path;

pub const IDS: [&str; 3] = ["hy18", "hy7", "ocr"];
pub const VERSION: &str = "b13758";
#[derive(Clone, Deserialize)]
pub struct File {
    pub name: String,
    pub size: u64,
    pub sha: String,
    #[serde(default)]
    pub url: String,
}
#[cfg(feature = "debug-channel")]
impl File {
    // Optional staging area for machines without Internet access. Only filenames
    // from the compiled catalog are accepted; the digest is checked on import.
    pub fn offline(&self, root: &Path) -> Option<std::path::PathBuf> {
        let dir = root.parent()?.join(".ai-offline");
        if !dir.symlink_metadata().ok()?.is_dir() {
            return None;
        }
        let path = dir.join(self.url.rsplit('/').next()?);
        let meta = path.symlink_metadata().ok()?;
        (meta.is_file() && meta.len() == self.size).then_some(path)
    }
}
pub fn name(id: &str) -> &'static str {
    match id {
        "hy18" => "HY-MT1.5-1.8B",
        "hy7" => "HY-MT1.5-7B",
        "ocr" => "PaddleOCR-VL-1.8",
        _ => "llama.cpp",
    }
}
pub fn source(id: &str) -> String {
    let owner = if id == "ocr" {
        "PaddlePaddle"
    } else {
        "tencent"
    };
    format!("https://huggingface.co/{owner}/{}-GGUF", name(id))
}
pub fn weights(id: &str) -> Vec<File> {
    let file = |local: &str, suffix: &str, size: u64, sha: &str| File {
        name: local.into(),
        size,
        sha: sha.into(),
        url: format!("{}/resolve/main/{}{suffix}.gguf", source(id), name(id)),
    };
    match id {
        "hy18" => vec![file(
            "model.gguf",
            "-Q4_K_M",
            1133080512,
            "4383ac0c3c8e476de98ff979c2a3f069f8c4fb385e7860cf2d28da896cc477c7",
        )],
        "hy7" => vec![file(
            "model.gguf",
            "-Q4_K_M",
            4624649312,
            "fc87637e4dd29547811a28170770c2ac17725fb7690b7c4aafa4f463c3e77568",
        )],
        "ocr" => vec![
            file(
                "model.gguf",
                "-GGUF",
                935768736,
                "01583c92c074f87c87b6b79f40097848fdc79c752eb312dd77dfed4af61414ac",
            ),
            file(
                "mmproj.gguf",
                "-GGUF-mmproj",
                881770560,
                "7562bdda11508e21e988791409a01b2e65a7e7dd97d8ecd5baec475ec76ab567",
            ),
        ],
        _ => vec![],
    }
}
pub fn installed(root: &Path, id: &str) -> bool {
    IDS.contains(&id)
        && weights(id).iter().all(|f| {
            root.join("models")
                .join(id)
                .join(&f.name)
                .symlink_metadata()
                .is_ok_and(|m| m.is_file() && m.len() == f.size)
        })
}
pub fn packages(backend: &str) -> Vec<File> {
    let platform = match std::env::consts::OS {
        "windows" => "win",
        "linux" => "ubuntu",
        "macos" => "macos",
        _ => return vec![],
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return vec![],
    };
    let ext = if platform == "win" { "zip" } else { "tar.gz" };
    let variant = match (platform, backend) {
        ("macos", "metal") | ("ubuntu", "cpu") => "",
        ("macos", _) => return vec![],
        ("win", "cpu") => "-cpu",
        (_, "cuda") => "-cuda-13.5",
        (_, "vulkan") => "-vulkan",
        _ => return vec![],
    };
    let suffix = format!("bin-{platform}{variant}-{arch}.{ext}");
    let assets: Vec<File> =
        serde_json::from_str(include_str!("assets.json")).expect("bundled llama.cpp manifest");
    assets
        .into_iter()
        .filter(|a| a.name.ends_with(&suffix))
        .map(|mut a| {
            a.url = format!(
                "https://github.com/ggml-org/llama.cpp/releases/download/{VERSION}/{}",
                a.name
            );
            a
        })
        .collect()
}
pub fn available() -> Vec<&'static str> {
    ["cpu", "metal", "cuda", "vulkan"]
        .into_iter()
        .filter(|b| !packages(b).is_empty())
        .collect()
}
pub fn ready(root: &Path, backend: &str) -> bool {
    let dir = root.join("runtimes").join(backend);
    dir.join(format!("llama-server{}", std::env::consts::EXE_SUFFIX))
        .is_file()
        && dir.join(VERSION).is_file()
}
pub fn backends(root: &Path) -> Vec<&'static str> {
    available().into_iter().filter(|b| ready(root, b)).collect()
}
pub fn preferred(backend: &str) -> Result<&'static str, String> {
    let supported = available();
    let nvidia = if cfg!(windows) {
        std::env::var_os("SystemRoot")
            .is_some_and(|w| Path::new(&w).join("System32/nvidia-smi.exe").is_file())
    } else {
        Path::new("/dev/nvidiactl").exists()
    };
    let choice = if backend != "auto" {
        backend
    } else if cfg!(target_os = "macos") {
        "metal"
    } else if nvidia {
        "cuda"
    } else if cfg!(windows)
        && std::env::var_os("SystemRoot")
            .is_some_and(|w| Path::new(&w).join("System32/vulkan-1.dll").is_file())
        || Path::new("/dev/dri").exists()
    {
        "vulkan"
    } else {
        "cpu"
    };
    supported
        .into_iter()
        .find(|&b| b == choice)
        .ok_or_else(|| "该平台暂无匹配的官方运行包".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manifest() {
        for id in IDS {
            assert!(!weights(id).is_empty());
            for f in weights(id) {
                assert_eq!(f.sha.len(), 64);
                assert!(f.url.starts_with("https://huggingface.co/"));
            }
        }
        for b in available() {
            let files = packages(b);
            assert_eq!(files.len(), if b == "cuda" { 2 } else { 1 });
            for f in files {
                assert_eq!(f.sha.len(), 64);
                assert!(f.size > 0);
            }
        }
    }
}
