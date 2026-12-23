// User-held recovery codes authorize password resets only. The encrypted
// account_keys.recovery envelope remains internal to the storage layer.
use super::{check, err, password, set_password, validate_password, Accounts};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;

const INVALID: &str = "用户名或恢复密钥无效，或账号不可用";

fn generate() -> Result<String, String> {
    // Exactly 32 symbols so each random byte contributes five unbiased bits.
    const ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut bytes = [0u8; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "恢复密钥生成失败")?;
    let mut code = String::from("NTK");
    for group in bytes.chunks_exact(4) {
        code.push('-');
        for byte in group {
            code.push(ALPHABET[usize::from(byte & 31)] as char);
        }
    }
    Ok(code)
}

fn fingerprint(id: &str, code: &str) -> digest::Digest {
    let mut ctx = digest::Context::new(&digest::SHA256);
    ctx.update(b"node-tools/account-recovery/v1\0");
    ctx.update(id.as_bytes());
    ctx.update(b"\0");
    ctx.update(code.as_bytes());
    ctx.finish()
}

impl Accounts {
    pub(super) fn manage_recovery(
        &mut self,
        channel: super::Channel,
        token: &str,
        body: Value,
        revoke: bool,
    ) -> Result<Value, String> {
        let id = self.authenticate(channel, token)?.id.clone();
        let db = self.db.get_mut().map_err(err)?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        let passwordless =
            channel == super::Channel::Desktop && id == "root" && password(&tx, &id)?.is_none();
        if !passwordless
            && !check(
                &tx,
                &id,
                body["currentPassword"].as_str().unwrap_or_default(),
            )?
        {
            return Err("当前密码错误".into());
        }
        let (action, result) = if revoke {
            tx.execute("DELETE FROM recovery_codes WHERE id=?1", [&id])
                .map_err(err)?;
            ("revokeRecoveryKey", Value::Null)
        } else {
            let code = generate()?;
            tx.execute(
                "INSERT OR REPLACE INTO recovery_codes(id,digest) VALUES(?1,?2)",
                params![id, fingerprint(&id, &code).as_ref()],
            )
            .map_err(err)?;
            ("generateRecoveryKey", json!({"recoveryKey":code}))
        };
        tx.execute(
            "INSERT INTO account_events(actor,action,target) VALUES(?1,?2,?1)",
            params![id, action],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(result)
    }

    pub(super) fn recover_password(&mut self, body: Value) -> Result<Value, String> {
        let new_password = body["password"].as_str().unwrap_or_default();
        validate_password(new_password)?;
        let id = self
            .tree
            .id_by_name(body["username"].as_str().unwrap_or_default().trim())
            .unwrap_or_default();
        // Keep recovery throttling independent of normal login. Unknown names
        // share one bucket instead of allocating one for each submitted name.
        let bucket = format!("recover/{id}");
        let now = Instant::now();
        self.failures.retain(|_, (_, until)| *until > now);
        if self
            .failures
            .get(&bucket)
            .is_some_and(|(count, _)| *count >= 5)
        {
            return Err(INVALID.into());
        }
        let db = self.db.get_mut().map_err(err)?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        let expected: Option<Vec<u8>> = tx
            .query_row(
                "SELECT digest FROM recovery_codes WHERE id=?1",
                [&id],
                |r| r.get(0),
            )
            .optional()
            .map_err(err)?;
        let code = body["recoveryKey"].as_str().unwrap_or_default().trim();
        let actual = fingerprint(&id, code);
        if !bool::from(
            actual
                .as_ref()
                .ct_eq(expected.as_deref().unwrap_or(&[0; 32])),
        ) || !self.tree.active(&id)
        {
            self.failures
                .entry(bucket)
                .or_insert((0, now + Duration::from_secs(30)))
                .0 += 1;
            return Err(INVALID.into());
        }
        // A failed rewrap or commit must leave the original code usable.
        set_password(&tx, &self.master, &id, new_password)?;
        tx.execute("DELETE FROM recovery_codes WHERE id=?1", [&id])
            .map_err(err)?;
        tx.execute(
            "INSERT INTO account_events(actor,action,target) VALUES(?1,'recoverPassword',?1)",
            [&id],
        )
        .map_err(err)?;
        let revoked = self.server.revoke(&tx, |_, login| login.id == id, "")?;
        tx.commit().map_err(err)?;
        self.server.forget(revoked);
        self.failures.remove(&bucket);
        self.failures.remove(&id);
        if self.login.as_ref().is_some_and(|login| login.id == id) {
            self.login = None;
            crate::mcp_switch::identity_changed();
        }
        Ok(Value::Null)
    }
}
