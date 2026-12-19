// The login verifier is never used as an encryption key. An independent salt
// protects the password envelope. The recovery envelope is also needed by MCP.
use super::{err, master, ITERATIONS};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM},
    pbkdf2,
    rand::{SecureRandom, SystemRandom},
};
use rusqlite::{params, Connection};
use std::path::Path;
use zeroize::Zeroizing;

pub(crate) type Key = Zeroizing<[u8; 32]>;

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut buf = [0; N];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| "无法生成随机密钥")?;
    Ok(buf)
}

fn derive(password: &str, salt: &[u8]) -> Key {
    let mut key = Key::default();
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        ITERATIONS,
        salt,
        password.as_bytes(),
        key.as_mut(),
    );
    key
}

fn cipher(key: &Key) -> Result<LessSafeKey, String> {
    UnboundKey::new(&AES_256_GCM, key.as_ref())
        .map(LessSafeKey::new)
        .map_err(|_| "密钥无效".into())
}

fn seal(key: &Key, aad: &str, data: &Key) -> Result<Vec<u8>, String> {
    let iv = random::<12>()?;
    let mut out = data.to_vec();
    cipher(key)?
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(iv),
            Aad::from(aad.as_bytes()),
            &mut out,
        )
        .map_err(|_| "保护用户密钥失败")?;
    Ok([iv.as_slice(), &out].concat())
}

fn open(key: &Key, aad: &str, data: Vec<u8>) -> Result<Key, String> {
    let mut data = Zeroizing::new(data);
    if data.len() != 60 {
        return Err("用户密钥记录无效".into());
    }
    let (iv, bytes) = data.split_at_mut(12);
    let plain = cipher(key)?
        .open_in_place(
            Nonce::try_assume_unique_for_key(iv).map_err(|_| "密钥格式错误")?,
            Aad::from(aad.as_bytes()),
            bytes,
        )
        .map_err(|_| "用户密钥验证失败，请检查原设备上的密钥存储")?;
    Ok(Key::new(plain.try_into().map_err(|_| "用户密钥长度无效")?))
}

pub(super) fn initialize(db: &mut Connection, dir: &Path) -> Result<(Key, Key), String> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(err)?;
    let fresh = !tx.table_exists(None, "account_keys").map_err(err)?;
    let master = Key::new(master::load(dir, fresh)?);
    if fresh {
        tx.execute_batch(
            "CREATE TABLE account_keys(
            id TEXT PRIMARY KEY, recovery BLOB NOT NULL, salt BLOB, wrapped BLOB,
            CHECK ((salt IS NULL) = (wrapped IS NULL)))",
        )
        .map_err(err)?;
        // Existing accounts acquire a password envelope on their first verified login.
        let mut stmt = tx
            .prepare("SELECT 'root' UNION SELECT id FROM credentials")
            .map_err(err)?;
        for id in stmt.query_map([], |r| r.get::<_, String>(0)).map_err(err)? {
            provision(&tx, &master, &id.map_err(err)?)?;
        }
    }
    let root = recover(&tx, &master, "root")?;
    tx.commit().map_err(err)?;
    Ok((master, root))
}

pub(super) fn provision(db: &Connection, master: &Key, id: &str) -> Result<(), String> {
    let data = Key::new(random()?);
    let recovery = seal(master, &format!("recovery/v1/{id}"), &data)?;
    db.execute(
        "INSERT INTO account_keys(id,recovery) VALUES(?1,?2)",
        params![id, recovery],
    )
    .map_err(err)?;
    Ok(())
}

pub(super) fn recover(db: &Connection, master: &Key, id: &str) -> Result<Key, String> {
    let bytes = db
        .query_row("SELECT recovery FROM account_keys WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .map_err(err)?;
    open(master, &format!("recovery/v1/{id}"), bytes)
}

pub(super) fn rewrap(
    db: &Connection,
    master: &Key,
    id: &str,
    password: &str,
) -> Result<Key, String> {
    let data = recover(db, master, id)?;
    if password.is_empty() {
        db.execute(
            "UPDATE account_keys SET salt=NULL,wrapped=NULL WHERE id=?1",
            [id],
        )
        .map_err(err)?;
    } else {
        let salt = random::<16>()?;
        let bytes = seal(&derive(password, &salt), &format!("login/v1/{id}"), &data)?;
        db.execute(
            "UPDATE account_keys SET salt=?2,wrapped=?3 WHERE id=?1",
            params![id, salt, bytes],
        )
        .map_err(err)?;
    }
    Ok(data)
}

// Only called after verification against the independent credentials table.
pub(super) fn login(
    db: &Connection,
    master: &Key,
    id: &str,
    password: &str,
) -> Result<Key, String> {
    let (salt, wrapped): (Option<Vec<u8>>, Option<Vec<u8>>) = db
        .query_row(
            "SELECT salt,wrapped FROM account_keys WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(err)?;
    match (salt, wrapped) {
        (None, None) => rewrap(db, master, id, password),
        (Some(salt), Some(bytes)) if salt.len() == 16 => {
            let data = open(&derive(password, &salt), &format!("login/v1/{id}"), bytes)?;
            if data != recover(db, master, id)? {
                return Err("用户密钥与恢复记录不一致".into());
            }
            Ok(data)
        }
        _ => Err("用户密钥记录不完整".into()),
    }
}
