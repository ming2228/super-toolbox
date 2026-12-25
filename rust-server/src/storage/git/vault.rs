// Names are derived from the legacy URL, service account or SSH key identity, never user-provided vault paths.
use ring::digest::{digest, SHA256};
fn target(id: &str) -> String {
    let hash = digest(&SHA256, id.as_bytes());
    let mut s = String::from(if option_env!("SUPER_TOOLBOX_DEBUG_BUILD").is_some() {
        "SuperToolboxDebug/Git/"
    } else {
        "SuperToolbox/Git/"
    });
    for byte in hash.as_ref() {
        use std::fmt::Write;
        write!(&mut s, "{byte:02x}").unwrap();
    }
    s
}
pub(super) fn exists(id: &str) -> bool {
    read(id).is_some()
}
pub(super) fn read(id: &str) -> Option<String> {
    platform::read(&target(id))
}
pub(super) fn save(id: &str, secret: &str) -> Result<(), String> {
    platform::save(&target(id), secret)
}
pub(super) fn clear(id: &str) -> Result<(), String> {
    platform::clear(&target(id))
}
#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Security::Credentials::*;
    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }
    pub fn read(id: &str) -> Option<String> {
        let mut data = std::ptr::null_mut();
        unsafe {
            if CredReadW(wide(id).as_ptr(), CRED_TYPE_GENERIC, 0, &mut data) == 0 {
                return None;
            }
            let entry = &*data;
            let result = if entry.CredentialBlobSize > 0 && !entry.CredentialBlob.is_null() {
                let bytes = std::slice::from_raw_parts(
                    entry.CredentialBlob,
                    entry.CredentialBlobSize as usize,
                );
                std::str::from_utf8(bytes).ok().map(str::to_owned)
            } else {
                None
            };
            CredFree(data.cast());
            result
        }
    }
    pub fn save(id: &str, secret: &str) -> Result<(), String> {
        let mut name = wide(id);
        let entry = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: name.as_mut_ptr(),
            CredentialBlobSize: secret.len() as u32,
            CredentialBlob: secret.as_ptr().cast_mut(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            ..Default::default()
        };
        if unsafe { CredWriteW(&entry, 0) } == 0 {
            return Err("无法保存到 Windows 凭据管理器，请检查凭据长度和系统权限".into());
        }
        Ok(())
    }
    pub fn clear(id: &str) -> Result<(), String> {
        if unsafe { CredDeleteW(wide(id).as_ptr(), CRED_TYPE_GENERIC, 0) } == 0
            && std::io::Error::last_os_error().raw_os_error() != Some(1168)
        {
            return Err("无法清除系统凭据".into());
        }
        Ok(())
    }
}
#[cfg(target_os = "macos")]
mod platform {
    use security_framework::passwords::*;
    const SERVICE: &str = "SuperToolbox.Git";
    pub fn read(id: &str) -> Option<String> {
        String::from_utf8(get_generic_password(SERVICE, id).ok()?).ok()
    }
    pub fn save(id: &str, secret: &str) -> Result<(), String> {
        set_generic_password(SERVICE, id, secret.as_bytes())
            .map_err(|_| "系统钥匙串写入失败".into())
    }
    pub fn clear(id: &str) -> Result<(), String> {
        match delete_generic_password(SERVICE, id) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == -25300 => Ok(()),
            _ => Err("系统钥匙串清除失败".into()),
        }
    }
}
#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use std::{io::Write, process::Stdio};
    fn execute(op: &str, id: &str, input: Option<&str>) -> Option<String> {
        let mut c = crate::background::command("secret-tool");
        c.arg(op);
        if op == "store" {
            c.arg("--label=Super Toolbox Git");
        }
        let mut child = c
            .args(["service", "SuperToolbox.Git", "key", id])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        if let Some(value) = input {
            child.stdin.take()?.write_all(value.as_bytes()).ok()?;
        }
        let out = child.wait_with_output().ok()?;
        if !out.status.success() {
            return None;
        }
        String::from_utf8(out.stdout).ok()
    }
    pub fn read(id: &str) -> Option<String> {
        execute("lookup", id, None)
    }
    pub fn save(id: &str, s: &str) -> Result<(), String> {
        execute("store", id, Some(s))
            .map(|_| ())
            .ok_or_else(|| "请检查 secret-tool 和系统密钥环".into())
    }
    pub fn clear(id: &str) -> Result<(), String> {
        execute("clear", id, None)
            .map(|_| ())
            .ok_or_else(|| "系统密钥环清除失败".into())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(windows)]
    fn isolated_vault_roundtrip() {
        let id = uuid::Uuid::new_v4().to_string();
        save(&id, "临时测试").unwrap();
        let value = read(&id);
        clear(&id).unwrap();
        assert_eq!(value.as_deref(), Some("临时测试"));
        assert!(!exists(&id));
    }
}
