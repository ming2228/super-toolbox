use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM},
    digest,
    rand::{SecureRandom, SystemRandom},
};
use std::cell::RefCell;

fn machine_id() -> Result<String, String> {
    let raw = if cfg!(target_os = "macos") {
        let out = crate::background::command("/usr/sbin/ioreg")
            .args(["-rd1", "-c", "IOPlatformExpertDevice"])
            .output()
            .map_err(|_| "无法读取设备标识")?;
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .find(|s| s.contains("\"IOPlatformUUID\""))
            .and_then(|s| s.split_once('='))
            .map(|(_, v)| v.trim().trim_matches('"').to_owned())
    } else if cfg!(windows) {
        let out = crate::background::command("reg.exe")
            .args([
                "query",
                r"HKLM\SOFTWARE\Microsoft\Cryptography",
                "/v",
                "MachineGuid",
            ])
            .output()
            .map_err(|_| "无法读取设备标识")?;
        String::from_utf8_lossy(&out.stdout)
            .split_once("REG_SZ")
            .map(|(_, v)| v.trim().to_owned())
    } else {
        ["/var/lib/dbus/machine-id", "/etc/machine-id"]
            .iter()
            .find_map(|p| std::fs::read_to_string(p).ok())
    };
    raw.map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .ok_or("无法读取设备标识，请在原设备上设置用户密钥后再迁移".into())
}

#[derive(Default)]
pub struct Crypto {
    // Only the account key may span dispatches during live HTTP loops.
    pinned: std::cell::Cell<Option<[u8; 32]>>,
    keys: RefCell<Vec<([u8; 32], LessSafeKey)>>,
}
impl Crypto {
    pub(super) fn pin(&self, material: &str) {
        self.pinned.set(Some(
            digest::digest(&digest::SHA256, material.as_bytes())
                .as_ref()
                .try_into()
                .unwrap(),
        ));
    }
    pub(super) fn unpin(&self) {
        self.pinned.set(None);
        self.clear();
    }
    pub fn clear(&self) {
        self.keys
            .borrow_mut()
            .retain(|(id, _)| Some(*id) == self.pinned.get());
    }
    pub fn call(&self, op: &str, input: String, material: String) -> Result<String, String> {
        match op {
            "encode64" => return Ok(STANDARD.encode(input)),
            "decode64" => {
                return STANDARD
                    .decode(input)
                    .map(|v| String::from_utf8_lossy(&v).into_owned())
                    .map_err(|_| "Invalid Base64".to_owned())
            }
            "device" => return machine_id(),
            "random" => {
                let mut bytes = [0; 32];
                SystemRandom::new()
                    .fill(&mut bytes)
                    .map_err(|_| "随机数生成失败")?;
                return Ok(URL_SAFE_NO_PAD.encode(bytes));
            }
            "hash" => {
                return Ok(digest::digest(&digest::SHA256, input.as_bytes())
                    .as_ref()
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect())
            }
            "equal" => {
                return Ok((bool::from(subtle::ConstantTimeEq::ct_eq(
                    input.as_bytes(),
                    material.as_bytes(),
                )))
                .to_string())
            }
            _ => (),
        }
        let id: [u8; 32] = digest::digest(&digest::SHA256, material.as_bytes())
            .as_ref()
            .try_into()
            .unwrap();
        let mut keys = self.keys.borrow_mut();
        if !keys.iter().any(|(k, _)| k == &id) {
            let mut bytes = [0; 32];
            let params = scrypt::Params::new(14, 8, 1, 32).map_err(|_| "密钥参数错误")?;
            scrypt::scrypt(
                material.as_bytes(),
                b"node-tools-vault-v1",
                &params,
                &mut bytes,
            )
            .map_err(|_| "派生失败")?;
            let key = UnboundKey::new(&AES_256_GCM, &bytes).map_err(|_| "密钥错误")?;
            bytes.fill(0);
            keys.push((id, LessSafeKey::new(key)));
        }
        let key = &keys.iter().find(|(k, _)| k == &id).unwrap().1;
        let mut iv = [0; 12];
        if op == "encrypt" {
            SystemRandom::new()
                .fill(&mut iv)
                .map_err(|_| "随机数生成失败")?;
            let mut bytes = input.into_bytes();
            let tag = key
                .seal_in_place_separate_tag(
                    Nonce::assume_unique_for_key(iv),
                    Aad::empty(),
                    &mut bytes,
                )
                .map_err(|_| "加密失败")?;
            return Ok(STANDARD.encode([&iv[..], tag.as_ref(), &bytes].concat()));
        }
        let buf = STANDARD.decode(input).map_err(|_| "密文错误")?;
        if buf.len() < 28 {
            return Err("密文过短".into());
        }
        iv.copy_from_slice(&buf[..12]);
        let mut bytes = [&buf[28..], &buf[12..28]].concat();
        let plain = key
            .open_in_place(Nonce::assume_unique_for_key(iv), Aad::empty(), &mut bytes)
            .map_err(|_| "解密失败，请检查设备或密钥")?;
        String::from_utf8(plain.to_owned()).map_err(|_| "密文内容错误".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_active_workspace_key_survives_dispatch() {
        let crypto = Crypto::default();
        crypto.pin("workspace");
        let ciphertext = crypto
            .call("encrypt", "data".into(), "workspace".into())
            .unwrap();
        crypto
            .call("encrypt", "another".into(), "other".into())
            .unwrap();
        crypto.clear();
        assert_eq!(crypto.keys.borrow().len(), 1);
        assert_eq!(
            crypto
                .call("decrypt", ciphertext, "workspace".into())
                .unwrap(),
            "data"
        );
        assert_eq!(crypto.keys.borrow().len(), 1);
        crypto.unpin();
        assert!(crypto.keys.borrow().is_empty());
    }
}
