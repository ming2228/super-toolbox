// A replay ticket authenticates client-provided SQL without retaining it on the server.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ring::hmac;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

static SECRET: LazyLock<hmac::Key> = LazyLock::new(|| {
    hmac::Key::generate(hmac::HMAC_SHA256, &ring::rand::SystemRandom::new())
        .expect("secure randomness for query tickets")
});

#[derive(Serialize, Deserialize)]
pub(super) struct Context {
    database: Option<String>,
    mode: String,
    source: Option<String>,
    editable: bool,
}
impl Context {
    pub(super) fn session_bound(&self) -> bool {
        self.source.is_some()
    }

    pub(super) async fn capture(session: &mut Session, stmt: &Value) -> Result<Self, Error> {
        let (database, mode): (Option<String>, String) =
            sqlx::query("SELECT DATABASE(), CAST(@@SESSION.sql_mode AS CHAR)")
                .try_map(|r| {
                    Ok((
                        mysql::optional_metadata_text(&r, 0)?,
                        mysql::metadata_text(&r, 1)?,
                    ))
                })
                .fetch_one(&mut session.conn)
                .await?;
        Ok(Self {
            database,
            mode,
            source: (session.pinned || session.pending || stmt["localOnly"] == true)
                .then(|| session.source.clone()),
            editable: stmt["rowSource"].is_object(),
        })
    }
    pub(super) async fn restore(
        &self,
        s: &mut Session,
        batch: &str,
        stmt: &mut Value,
    ) -> Result<(), Error> {
        if s.batch.is_empty() {
            if let Some(db) = &self.database {
                s.conn
                    .execute(format!("USE {}", ident(db)?).as_str())
                    .await?;
            }
        }
        let current = Self::capture(s, stmt).await?;
        if self.database != current.database || self.mode != current.mode {
            return Err("数据库或 SQL 模式已改变，请重新执行查询".into());
        }
        if !self.editable {
            stmt["rowSource"] = Value::Null;
        }
        s.batch = batch.to_owned();
        Ok(())
    }
    pub(super) fn allows(&self, s: Option<&Session>, batch: &str) -> bool {
        s.is_none_or(|s| s.batch == batch)
            && self
                .source
                .as_ref()
                .is_none_or(|id| s.is_some_and(|s| s.source == *id))
    }
    pub(super) fn issue(&self, key: &Binding<'_>) -> Result<String, Error> {
        let payload = B64.encode(serde_json::to_vec(self)?);
        let tag = hmac::sign(&SECRET, &serde_json::to_vec(&(key, &payload))?);
        Ok(format!("{}.{}", payload, B64.encode(tag.as_ref())))
    }
}
#[derive(Serialize)]
pub(super) struct Binding<'a>(
    pub &'a [u8],
    pub &'a str,
    pub &'a str,
    pub usize,
    pub &'a Value,
);
impl Binding<'_> {
    pub(super) fn verify(&self, token: &str) -> Result<Context, Error> {
        let (payload, signature) = token.split_once('.').ok_or("缺少查询凭证")?;
        hmac::verify(
            &SECRET,
            &serde_json::to_vec(&(self, payload))?,
            &B64.decode(signature)?,
        )
        .map_err(|_| "查询或连接已变更，请重新执行")?;
        Ok(serde_json::from_slice(&B64.decode(payload)?)?)
    }
}
