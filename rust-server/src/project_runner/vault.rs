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
    let mut data = Zeroizing::new(serde_json::to_vec(entries).map_err(|_| WRITE)?);
    let mut iv = [0; 12];
    SystemRandom::new().fill(&mut iv).map_err(|_| WRITE)?;
    cipher(key)
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(iv),
            Aad::from(label),
            &mut *data,
        )
        .map_err(|_| WRITE)?;
    let mut tmp =
        tempfile::NamedTempFile::new_in(file.parent().ok_or(WRITE)?).map_err(|_| WRITE)?;
    tmp.write_all(&iv)
        .and_then(|_| tmp.write_all(&data))
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|_| WRITE)?;
    tmp.persist(file).map_err(|_| WRITE)?;
    Ok(())
}
