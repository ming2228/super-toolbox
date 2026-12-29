use serde_json::Value;
use std::path::Path;

#[cfg(target_os = "macos")]
mod jsc;
#[cfg(target_os = "macos")]
const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/wasi.js"));
const UNAVAILABLE: &str = "当前平台不支持 JavaScriptCore WebAssembly";

pub(super) fn evaluate(script: &str) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        jsc::Context::new()?.eval(script)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = script;
        Err(UNAVAILABLE.into())
    }
}

pub(super) fn evaluate_then(
    script: &str,
    result: &str,
    code: &str,
    source: &str,
) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        let ctx = jsc::Context::new()?;
        ctx.eval(BUNDLE)?;
        ctx.text("luaCode", code)?;
        ctx.text("luaSource", source)?;
        ctx.eval(script)?;
        ctx.eval(result)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (script, result, code, source);
        Err(UNAVAILABLE.into())
    }
}

pub(super) fn supported() -> bool {
    static SUPPORTED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    const PROBE: &str = concat!(
        "new WebAssembly.Instance(new WebAssembly.Module(",
        "new Uint8Array([0,97,115,109,1,0,0,0])));'ok'"
    );
    *SUPPORTED.get_or_init(|| evaluate(PROBE).as_deref() == Ok("ok"))
}

#[cfg(target_os = "macos")]
#[derive(serde::Deserialize)]
struct Package {
    url: String,
    file: String,
    size: u64,
    hash: String,
}
#[cfg(target_os = "macos")]
fn package(language: &str) -> Option<&'static Package> {
    static PACKAGES: std::sync::OnceLock<std::collections::HashMap<String, Package>> =
        std::sync::OnceLock::new();
    PACKAGES
        .get_or_init(|| {
            let json = BUNDLE
                .lines()
                .next()
                .and_then(|line| line.strip_prefix("//"))
                .unwrap_or_default();
            serde_json::from_str(json).unwrap_or_default()
        })
        .get(language)
}

// Only pinned browser modules can be downloaded. A failed verification
// returns to the existing loader, never to an unchecked guest.
pub(super) async fn prepare(language: &str, cache: &Path) -> bool {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (language, cache);
        false
    }
    #[cfg(target_os = "macos")]
    {
        let Some(p) = package(language) else {
            return false;
        };
        if !supported() {
            return false;
        }
        let final_path = cache.join(&p.file);
        match tokio::fs::symlink_metadata(&final_path).await {
            Ok(meta) if meta.is_file() && meta.len() == p.size => {
                let dir = cache.to_owned();
                tokio::task::spawn_blocking(move || verified(p, &dir).is_ok())
                    .await
                    .unwrap_or(false)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let Some(bytes) = download(p).await else {
                    return false;
                };
                let dir = cache.to_owned();
                tokio::task::spawn_blocking(move || publish(p, &dir, &bytes).is_ok())
                    .await
                    .unwrap_or(false)
            }
            _ => false,
        }
    }
}

#[cfg(target_os = "macos")]
fn valid(p: &Package, bytes: &[u8]) -> bool {
    bytes.len() as u64 == p.size
        && ring::digest::digest(&ring::digest::SHA256, bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
            == p.hash
}

#[cfg(target_os = "macos")]
async fn download(p: &Package) -> Option<Vec<u8>> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(45))
        .build()
        .ok()?;
    let mut response = client.get(&p.url).send().await.ok()?;
    if !response.status().is_success() || response.content_length().is_some_and(|n| n != p.size) {
        return None;
    }
    let mut bytes = Vec::with_capacity(p.size as usize);
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > p.size as usize - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(bytes)
}

#[cfg(target_os = "macos")]
fn publish(p: &Package, cache: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::{
        fs::DirBuilder,
        io::{Error, ErrorKind, Write},
        os::unix::fs::DirBuilderExt,
    };
    if !valid(p, bytes) {
        return Err(ErrorKind::InvalidData.into());
    }
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(cache)?;
    if !cache.symlink_metadata()?.is_dir() {
        return Err(ErrorKind::InvalidInput.into());
    }
    // NamedTempFile creates a 0600 file with O_EXCL. Publish it only once
    // complete and never replace a file, symlink or concurrent download.
    let mut file = tempfile::NamedTempFile::new_in(cache)?;
    file.write_all(bytes)?;
    file.flush()?;
    match file.persist_noclobber(cache.join(&p.file)) {
        Ok(_) => Ok(()),
        Err(e) if e.error.kind() == ErrorKind::AlreadyExists => {
            verified(p, cache).map(drop).map_err(Error::other)
        }
        Err(e) => Err(e.error),
    }
}

#[cfg(target_os = "macos")]
fn verified(p: &Package, cache: &Path) -> Result<Vec<u8>, String> {
    use std::{io::Read, os::unix::fs::OpenOptionsExt};
    let invalid = "运行环境完整性校验失败";
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(cache.join(&p.file))
        .map_err(|_| invalid)?;
    let meta = file.metadata().map_err(|_| invalid)?;
    if !meta.is_file() || meta.len() != p.size {
        return Err(invalid.into());
    }
    let mut bytes = Vec::with_capacity(p.size as usize);
    file.take(p.size + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid)?;
    if !valid(p, &bytes) {
        return Err(invalid.into());
    }
    Ok(bytes)
}

pub(super) fn execute(language: &str, code: &str, source: &str) -> Result<Value, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (language, code, source);
        Err(UNAVAILABLE.into())
    }
    #[cfg(target_os = "macos")]
    {
        if code.encode_utf16().count() > 256 * 1024
            || source.encode_utf16().count() > 16 * 1024 * 1024
        {
            return Err("源数据最多 16M 字符，脚本最多 256K 字符".into());
        }
        let p = package(language).ok_or("不支持的脚本语言")?;
        let cache = std::env::var_os("SUPER_TOOLBOX_WASI_DIR").ok_or(UNAVAILABLE)?;
        let bytes = verified(p, Path::new(&cache))?;
        let ctx = jsc::Context::new()?;
        ctx.eval(BUNDLE)?;
        ctx.bytes("moduleBytes", bytes)?;
        ctx.text("language", language)?;
        ctx.text("code", code)?;
        ctx.text("source", source)?;
        let raw = ctx.eval("runWasi(language,moduleBytes,code,source)")?;
        let response: Value = serde_json::from_str(&raw).map_err(|_| "脚本执行器返回无效数据")?;
        if let Some(error) = response["error"].as_str() {
            return Err(error.into());
        }
        Ok(response)
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    #[test]
    fn browser_manifest_has_pinned_interpreters() {
        for language in ["python", "php", "ruby"] {
            let p = package(language).unwrap();
            assert!(p.url.starts_with("https://") && p.url.ends_with(&p.file));
            assert!(p.size > 0 && p.hash.len() == 64);
        }
        assert!(package("../python").is_none());
    }

    #[test]
    fn cache_rejects_tampering_and_symlinks_without_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let p = Package {
            url: String::new(),
            file: "fixture.wasm".into(),
            size: 3,
            hash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".into(),
        };
        let path = dir.path().join(&p.file);
        assert!(publish(&p, dir.path(), b"bad").is_err());
        assert!(!path.exists());
        publish(&p, dir.path(), b"abc").unwrap();
        publish(&p, dir.path(), b"abc").unwrap();
        assert_eq!(verified(&p, dir.path()).unwrap(), b"abc");
        std::fs::write(&path, b"bad").unwrap();
        assert!(publish(&p, dir.path(), b"abc").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"bad");
        let link = Package {
            file: "link.wasm".into(),
            ..p
        };
        std::os::unix::fs::symlink(&path, dir.path().join(&link.file)).unwrap();
        assert!(publish(&link, dir.path(), b"abc").is_err());
        assert!(verified(&link, dir.path()).is_err());
    }
    #[test]
    fn codecs_handle_stream_boundaries_and_opaque_input() {
        assert!(supported());
        let script = "const d=new TextDecoder(), v=new TextEncoder().encode(luaCode);
            globalThis.answer=d.decode(v.slice(0,2),{stream:true})+d.decode(v.slice(2))+luaSource";
        let answer = evaluate_then(script, "answer", "😀中文\0", "';throw 123").unwrap();
        assert_eq!(answer, "😀中文\0';throw 123");
    }
}
