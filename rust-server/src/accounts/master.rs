use ring::rand::{SecureRandom, SystemRandom};
use std::{
    fs::OpenOptions,
    io::{ErrorKind, Read, Write},
    path::Path,
};
use zeroize::Zeroizing;

#[cfg(test)]
const FILE: &str = ".accounts-master-test";
#[cfg(not(test))]
const FILE: &str = ".accounts-master-v1";
const INVALID: &str = "本机主密钥数据异常";
const MISSING: &str = "本机主密钥丢失，请恢复原密钥";
const READ: &str = "无法读取本机主密钥";
const WRITE: &str = "无法保存本机主密钥";

/// Only allow creation before any encrypted account records exist.
pub(crate) fn load(dir: &Path, create: bool) -> Result<[u8; 32], String> {
    let path = dir.join(FILE);
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = match options.open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound && create => {
            let mut key = Zeroizing::new([0; 32]);
            SystemRandom::new()
                .fill(&mut key[..])
                .map_err(|_| "无法生成本机主密钥")?;
            let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| WRITE)?;
            let record = platform::seal(&key)?;
            tmp.write_all(&record)
                .and_then(|_| tmp.as_file().sync_all())
                .map_err(|_| WRITE)?;
            // Publish only a complete record and never overwrite a concurrent initializer.
            return match tmp.persist_noclobber(&path) {
                Ok(_) => Ok(*key),
                Err(e) if e.error.kind() == ErrorKind::AlreadyExists => load(dir, false),
                Err(_) => Err(WRITE.into()),
            };
        }
        Err(e) if e.kind() == ErrorKind::NotFound => return Err(MISSING.into()),
        Err(_) => return Err(READ.into()),
    };
    let meta = file.metadata().map_err(|_| READ)?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > 4096 {
        return Err(INVALID.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            return Err("本机主密钥文件必须由当前用户独占".into());
        }
    }
    let mut record = Zeroizing::new(vec![0; meta.len() as usize]);
    (&file).read_exact(&mut record).map_err(|_| READ)?;
    let key = platform::open(record)?;
    key.as_slice().try_into().map_err(|_| INVALID.into())
}

#[cfg(any(test, not(any(target_os = "macos", windows))))]
mod platform {
    use super::*;
    pub(super) fn seal(key: &[u8; 32]) -> Result<Zeroizing<Vec<u8>>, String> {
        Ok(Zeroizing::new(key.to_vec()))
    }
    pub(super) fn open(record: Zeroizing<Vec<u8>>) -> Result<Zeroizing<Vec<u8>>, String> {
        Ok(record)
    }
}

#[cfg(all(not(test), target_os = "macos"))]
mod platform {
    use super::*;
    use security_framework::passwords::{get_generic_password, set_generic_password};
    use uuid::Uuid;

    const SERVICE: &str = "super-toolbox.accounts.master.v1";
    const LEGACY: &str = "node-tools.accounts.master.v1";

    pub(super) fn seal(key: &[u8; 32]) -> Result<Zeroizing<Vec<u8>>, String> {
        // Each installation has its own random reference, independent of path renames.
        let id = Uuid::new_v4();
        set_generic_password(SERVICE, &id.to_string(), key).map_err(|_| "无法写入系统钥匙串")?;
        Ok(Zeroizing::new(id.as_bytes().to_vec()))
    }

    pub(super) fn open(record: Zeroizing<Vec<u8>>) -> Result<Zeroizing<Vec<u8>>, String> {
        let id = Uuid::from_slice(&record).map_err(|_| INVALID)?;
        let name = id.to_string();
        match get_generic_password(SERVICE, &name) {
            Ok(key) => Ok(Zeroizing::new(key)),
            // Only fall back on errSecItemNotFound. Never replace a denied item.
            Err(e) if e.code() == -25300 => {
                let key = Zeroizing::new(get_generic_password(LEGACY, &name)
                    .map_err(|_| "无法读取旧版钥匙串中的本机主密钥")?);
                if key.len() != 32 { return Err(INVALID.into()); }
                set_generic_password(SERVICE, &name, &key)
                    .map_err(|_| "无法保存新版钥匙串中的本机主密钥")?;
                Ok(key)
            }
            Err(_) => Err("无法读取系统钥匙串中的本机主密钥".into()),
        }
    }
}

#[cfg(all(not(test), windows))]
mod platform {
    use super::*;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    use zeroize::Zeroize;

    pub(super) fn seal(key: &[u8; 32]) -> Result<Zeroizing<Vec<u8>>, String> {
        dpapi(Zeroizing::new(key.to_vec()), true)
    }
    pub(super) fn open(record: Zeroizing<Vec<u8>>) -> Result<Zeroizing<Vec<u8>>, String> {
        dpapi(record, false)
    }

    fn dpapi(mut bytes: Zeroizing<Vec<u8>>, protect: bool) -> Result<Zeroizing<Vec<u8>>, String> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_mut_ptr(),
        };
        let mut out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: null_mut(),
        };
        // DPAPI borrows input for this call and returns a LocalAlloc buffer on success.
        // Omitting CRYPTPROTECT_LOCAL_MACHINE binds protection to the current user.
        unsafe {
            let ok = if protect {
                CryptProtectData(
                    &input,
                    null(),
                    null(),
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    null_mut(),
                    null(),
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out,
                )
            };
            if ok == 0 || out.pbData.is_null() {
                return Err("Windows 当前用户无法保护或读取本机主密钥".into());
            }
            let data = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
            let result = Zeroizing::new(data.to_vec());
            data.zeroize();
            LocalFree(out.pbData.cast());
            Ok(result)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_stable_and_scoped_to_each_installation() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        assert!(load(a.path(), false).is_err());
        let key = load(a.path(), true).unwrap();
        assert!(key == load(a.path(), false).unwrap());
        assert!(key == load(a.path(), true).unwrap());
        assert!(key != load(b.path(), true).unwrap());
        std::fs::remove_file(a.path().join(FILE)).unwrap();
        assert!(load(a.path(), false).is_err());
        assert!(!a.path().join(FILE).exists());
    }

    #[test]
    fn malformed_record_is_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        load(dir.path(), true).unwrap();
        let file = dir.path().join(FILE);
        std::fs::write(&file, b"invalid").unwrap();
        assert!(load(dir.path(), true).is_err());
        assert!(std::fs::read(file).unwrap() == b"invalid");
    }

    #[cfg(unix)]
    #[test]
    fn refuse_public_permissions_and_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(FILE);
        load(dir.path(), true).unwrap();
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(load(dir.path(), true).is_err());
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        let other = tempfile::tempdir().unwrap();
        symlink(file, other.path().join(FILE)).unwrap();
        assert!(load(other.path(), true).is_err());
    }
}
