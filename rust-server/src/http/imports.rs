// Keep only an encrypted copy of the original file, never a decrypted
// workspace, password, share key or account token. The one-use random key
// travels in the authenticated JSON body, never in a URL or a cookie.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::{
    aead, digest,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use zeroize::Zeroizing;

const TTL: Duration = Duration::from_secs(5 * 60);
const MAX_FILE: usize = 32 * 1024 * 1024;
static BUDGET: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(64 * 1024 * 1024)));

#[derive(Default, Clone)]
pub(super) struct Cache(Arc<Mutex<HashMap<[u8; 32], Entry>>>);

struct Entry {
    file: Vec<u8>,
    _permit: OwnedSemaphorePermit,
    _release: tokio::sync::oneshot::Sender<()>,
    until: Instant,
}

fn id(session: &[u8], field: &str, token: &str) -> [u8; 32] {
    let mut h = digest::Context::new(&digest::SHA256);
    h.update(digest::digest(&digest::SHA256, session).as_ref());
    h.update(field.as_bytes());
    h.update(token.as_bytes());
    h.finish().as_ref().try_into().unwrap()
}

fn key(secret: &[u8]) -> Option<aead::LessSafeKey> {
    Some(aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, secret).ok()?,
    ))
}

// A fresh key is generated for each file and used for exactly one seal.
fn nonce() -> aead::Nonce {
    aead::Nonce::assume_unique_for_key([0; 12])
}

impl Cache {
    fn save(&self, session: &[u8], field: &str, body: &Value) -> Option<String> {
        let source = &body[field];
        let len = if field == "base64" {
            source
        } else {
            &source["ciphertext"]
        }
        .as_str()?
        .len();
        if len > MAX_FILE {
            return None;
        }
        let mut file = serde_json::to_vec(source).ok()?;
        if file.len() > MAX_FILE {
            return None;
        }
        let permit = BUDGET
            .clone()
            .try_acquire_many_owned((file.len() + 1024) as u32)
            .ok()?;
        let mut secret = Zeroizing::new([0u8; 32]);
        SystemRandom::new().fill(secret.as_mut()).ok()?;
        let token = URL_SAFE_NO_PAD.encode(secret.as_ref());
        let hash = id(session, field, &token);
        file.shrink_to_fit();
        file.reserve_exact(aead::AES_256_GCM.tag_len());
        key(secret.as_ref())?
            .seal_in_place_append_tag(nonce(), aead::Aad::from(hash), &mut file)
            .ok()?;
        let mut entries = self.0.lock().ok()?;
        if entries.len() >= 8 {
            return None;
        }
        let (release, done) = tokio::sync::oneshot::channel();
        entries.insert(
            hash,
            Entry {
                file,
                _permit: permit,
                _release: release,
                until: Instant::now() + TTL,
            },
        );
        let weak = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            if tokio::time::timeout(TTL, done).await.is_err() {
                if let Some(cache) = weak.upgrade() {
                    if let Ok(mut entries) = cache.lock() {
                        entries.remove(&hash);
                    }
                }
            }
        });
        Some(token)
    }

    pub fn finish(
        &self,
        mut packet: Value,
        path: &str,
        session: &[u8],
        body: &Value,
        requested: bool,
    ) -> Value {
        let field = match path {
            "dataShare/preview" => "envelope",
            "httpClient/import/preview" => "base64",
            _ => return packet,
        };
        if requested
            && packet["response"]["success"] == true
            && packet["response"]["result"].is_object()
        {
            if let Some(token) = self.save(session, field, body) {
                packet["response"]["result"]["importReceipt"] = token.into();
            }
        }
        packet
    }

    fn take(&self, session: &[u8], field: &str, token: &str, cancel: bool) -> Option<Value> {
        if token.len() != 43 {
            return None;
        }
        let hash = id(session, field, token);
        let mut entry = self.0.lock().ok()?.remove(&hash)?;
        if cancel || entry.until <= Instant::now() {
            return None;
        }
        let secret = Zeroizing::new(URL_SAFE_NO_PAD.decode(token).ok()?);
        let bytes = key(&secret)?
            .open_in_place(nonce(), aead::Aad::from(hash), &mut entry.file)
            .ok()?;
        serde_json::from_slice(bytes).ok()
    }

    pub fn restore(&self, path: &str, session: &[u8], body: &mut Value) -> Option<Value> {
        let field = match path {
            "dataShare/commit" | "dataShare/cancel" => "envelope",
            "httpClient/import/commit" | "httpClient/import/cancel" => "base64",
            _ => return None,
        };
        let token = body.as_object_mut()?.remove("importReceipt")?;
        let cancel = path.ends_with("/cancel");
        let file = self.take(session, field, token.as_str().unwrap_or_default(), cancel);
        if cancel {
            return Some(json!({"response":crate::ok(Value::Null).0}));
        }
        match file {
            Some(file) => {
                body[field] = file;
                None
            }
            None => Some(json!({"response":crate::error(410,"导入预览已失效，请重新预览").0})),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bound_to_session_workspace_and_kind_and_consumed_once() {
        let cache = Cache::default();
        let body = json!({"base64":"synthetic-secret", "password":"ignored"});
        let packet = json!({"response":{"success":true,"result":{}}});
        let preview = cache.finish(
            packet.clone(),
            "httpClient/import/preview",
            b"A",
            &body,
            true,
        );
        assert_eq!(
            cache.finish(
                packet.clone(),
                "httpClient/import/preview",
                b"A",
                &body,
                false
            ),
            packet
        );
        let token = preview["response"]["result"]["importReceipt"]
            .as_str()
            .unwrap();
        assert!(Cache::default()
            .take(b"A", "base64", token, false)
            .is_none());
        assert!(cache.take(b"B", "base64", token, false).is_none());
        assert!(cache.take(b"A", "envelope", token, false).is_none());
        assert!(cache
            .0
            .lock()
            .unwrap()
            .values()
            .all(|e| !e.file.windows(9).any(|b| b == b"synthetic")));
        let mut commit = json!({"importReceipt":token,"password":"new"});
        assert!(cache
            .restore("httpClient/import/commit", b"A", &mut commit)
            .is_none());
        assert_eq!(
            commit,
            json!({"password":"new","base64":"synthetic-secret"})
        );
        assert_eq!(
            cache
                .restore(
                    "httpClient/import/commit",
                    b"A",
                    &mut json!({"importReceipt":token})
                )
                .unwrap()["response"]["code"],
            410
        );
    }

    #[tokio::test]
    async fn cancel_expiry_and_limits() {
        let cache = Cache::default();
        let body = json!({"envelope":{"ciphertext":"only ciphertext"}});
        let issue = || cache.save(b"A", "envelope", &body).unwrap();
        let token = issue();
        cache
            .restore(
                "dataShare/cancel",
                b"A",
                &mut json!({"importReceipt":token}),
            )
            .unwrap();
        assert!(cache.take(b"A", "envelope", &token, false).is_none());
        let token = issue();
        cache
            .0
            .lock()
            .unwrap()
            .get_mut(&id(b"A", "envelope", &token))
            .unwrap()
            .until = Instant::now();
        assert!(cache.take(b"A", "envelope", &token, false).is_none());
        for _ in 0..8 {
            issue();
        }
        assert!(cache.save(b"A", "envelope", &body).is_none());
    }
}
