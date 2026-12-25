// Keep snapshots independent of IDEA. Only the root workspace key can open
// them. Never put environment values in the public profile, prefs or logs.
use super::{directories::Trust, Snapshot};
use std::{collections::BTreeSet, path::PathBuf};
const TRUST: &[u8] = b"node-tools/project-runner/trust/v1";
use crate::accounts::Key;
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM},
    rand::{SecureRandom, SystemRandom},
};
use std::{io::Write, path::Path};
use zeroize::Zeroizing;

const LABEL: &[u8] = b"node-tools/project-runner/v1";
const INVALID: &str = "运行配置无法解密或已损坏，未覆盖原文件";
const WRITE: &str = "无法保存加密运行配置";

fn cipher(key: &Key) -> LessSafeKey {
    LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key.as_ref()).expect("256-bit key"))
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum Records {
    Legacy(Vec<Snapshot>),
    Current {
        entries: Vec<Snapshot>,
        converted: BTreeSet<PathBuf>,
    },
}

pub(super) fn read(file: &Path, key: &Key) -> Result<(Vec<Snapshot>, BTreeSet<PathBuf>), String> {
    Ok(match load(file, key, LABEL)? {
        None => Default::default(),
        Some(Records::Legacy(entries)) => (entries, BTreeSet::new()),
        Some(Records::Current { entries, converted }) => (entries, converted),
    })
}
pub(super) fn read_trust(file: &Path, key: &Key) -> Result<Option<Trust>, String> {
    load(file, key, TRUST)
}
pub(super) fn load<T: serde::de::DeserializeOwned>(
    file: &Path,
    key: &Key,
    label: &[u8],
) -> Result<Option<T>, String> {
    if !file.try_exists().map_err(|_| INVALID)? {
        return Ok(None);
    }
    let mut data = Zeroizing::new(std::fs::read(file).map_err(|_| INVALID)?);
    if data.len() < 28 {
        return Err(INVALID.into());
    }
    let (iv, body) = data.split_at_mut(12);
    let nonce = Nonce::try_assume_unique_for_key(iv).map_err(|_| INVALID)?;
    let plain = cipher(key)
        .open_in_place(nonce, Aad::from(label), body)
        .map_err(|_| INVALID)?;
    serde_json::from_slice(plain)
        .map(Some)
        .map_err(|_| INVALID.into())
}

pub(super) fn save(
    file: &Path,
    key: &Key,
    entries: &[&Snapshot],
    converted: &BTreeSet<PathBuf>,
) -> Result<(), String> {
    #[derive(serde::Serialize)]
    struct RecordsRef<'a> {
        entries: &'a [&'a Snapshot],
        converted: &'a BTreeSet<PathBuf>,
    }
    persist(file, key, LABEL, &RecordsRef { entries, converted })
}
#[cfg(test)]
pub(super) fn legacy(file: &Path, key: &Key, entries: &[serde_json::Value]) -> Result<(), String> {
    persist(file, key, LABEL, entries)
}

pub(super) fn save_trust(file: &Path, key: &Key, trust: &Trust) -> Result<(), String> {
    persist(file, key, TRUST, trust)
}
pub(super) fn persist<T: serde::Serialize + ?Sized>(
    file: &Path,
    key: &Key,
    label: &[u8],
    entries: &T,
) -> Result<(), String> {
    let mut data = Zeroizing::new(
        serde_json::to_vec(entries)
            .map_err(|_| format!("{WRITE}：配置序列化失败，请检查路径编码和配置格式"))?,
    );
    let mut iv = [0; 12];
    SystemRandom::new()
        .fill(&mut iv)
        .map_err(|_| format!("{WRITE}：生成加密随机数失败"))?;
    cipher(key)
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(iv),
            Aad::from(label),
            &mut *data,
        )
        .map_err(|_| format!("{WRITE}：加密失败"))?;
    let parent = file
        .parent()
        .ok_or_else(|| format!("{WRITE}：配置路径无效"))?;
    let mut tmp =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| write_failure("创建临时文件", &e))?;
    tmp.write_all(&iv)
        .and_then(|_| tmp.write_all(&data))
        .map_err(|e| write_failure("写入临时文件", &e))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| write_failure("同步到磁盘", &e))?;
    tmp.persist(file)
        .map_err(|e| write_failure("替换配置文件", &e.error))?;
    Ok(())
}

fn write_failure(step: &str, error: &std::io::Error) -> String {
    use std::io::ErrorKind::*;
    // Never expose server paths or the configuration contents to the client.
    let reason = match error.kind() {
        PermissionDenied => "没有写入权限或文件正被占用",
        NotFound => "数据目录或临时文件不存在",
        StorageFull => "磁盘空间不足",
        ReadOnlyFilesystem => "文件系统只读",
        QuotaExceeded => "磁盘配额不足",
        IsADirectory | NotADirectory => "配置路径与目录冲突",
        _ => "文件操作失败",
    };
    let code = error
        .raw_os_error()
        .map(|n| format!("（系统错误码 {n}）"))
        .unwrap_or_default();
    format!("{WRITE}：{step}失败，{reason}{code}")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_save_identifies_the_stage_without_exposing_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let key = Key::new([3; 32]);
        let missing = tmp.path().join("private-name/settings.enc");
        let error = persist(&missing, &key, LABEL, &true).unwrap_err();
        assert!(error.contains("创建临时文件失败"));
        assert!(!error.contains("private-name"));
        let target = tmp.path().join("existing");
        std::fs::create_dir(&target).unwrap();
        let error = persist(&target, &key, LABEL, &true).unwrap_err();
        assert!(error.contains("替换配置文件失败"));
        assert!(target.is_dir());
        let bad = std::collections::BTreeMap::from([(("secret", 1), true)]);
        let error = persist(&missing, &key, LABEL, &bad).unwrap_err();
        assert!(error.contains("序列化失败"));
        assert!(!error.contains("secret"));
    }
}
