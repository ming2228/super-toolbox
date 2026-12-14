use super::*;
use rsa::{pkcs1::DecodeRsaPublicKey, pkcs8::DecodePublicKey, RsaPublicKey};
use russh::{
    client,
    keys::{self, key::PrivateKeyWithHashAlg, HashAlg, PublicKey},
};
use std::{io, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpStream, UnixListener, UnixStream},
};

struct Peer(String);
impl client::Handler for Peer {
    type Error = russh::Error;
    async fn check_server_key(&mut self, key: &PublicKey) -> Result<bool, Self::Error> {
        Ok(key.fingerprint(HashAlg::Sha256).to_string() == self.0)
    }
}
fn public_key(pem: &str) -> Result<RsaPublicKey, Error> {
    let pem = pem.trim_matches(char::from(0)).trim();
    RsaPublicKey::from_public_key_pem(pem)
        .or_else(|_| RsaPublicKey::from_pkcs1_pem(pem))
        .map_err(|_| "无效 RSA 公钥".into())
}
async fn forward<T: AsyncRead + AsyncWrite + Unpin>(
    local: UnixStream,
    remote: T,
    pin: Option<RsaPublicKey>,
) -> io::Result<()> {
    let (mut lr, mut lw) = local.into_split();
    let (mut rr, mut rw) = tokio::io::split(remote);
    let receive = async {
        if let Some(pin) = pin {
            // Inspect only the server's authentication messages. Never pass a mismatching key to SQLx.
            loop {
                let mut header = [0u8; 4];
                rr.read_exact(&mut header).await?;
                let size = u32::from_le_bytes([header[0], header[1], header[2], 0]) as usize;
                if size == 0 || size > 65536 {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                let mut packet = vec![0; size];
                rr.read_exact(&mut packet).await?;
                if packet[0] == 1 && size > 2 {
                    let key = std::str::from_utf8(&packet[1..])
                        .ok()
                        .and_then(|s| public_key(s).ok());
                    if key.as_ref() != Some(&pin) {
                        return Err(io::ErrorKind::PermissionDenied.into());
                    }
                }
                lw.write_all(&header).await?;
                lw.write_all(&packet).await?;
                if matches!(packet[0], 0 | 255) {
                    break;
                }
            }
        }
        tokio::io::copy(&mut rr, &mut lw).await.map(|_| ())
    };
    tokio::select! {res=receive=>res,res=tokio::io::copy(&mut lr,&mut rw)=>res.map(|_|())}
}
pub(super) async fn connect(
    cfg: &Value,
    options: MySqlConnectOptions,
    host: &str,
    port: u16,
) -> Result<MySqlConnection, Error> {
    let transport = &cfg["transport"];
    let pin = transport["serverPublicKey"]
        .as_str()
        .filter(|v| !v.is_empty())
        .map(public_key)
        .transpose()?;
    let pin = pin.filter(|_| transport["tls"] != true);
    let ssh = &transport["ssh"];
    // A private Unix socket lets SQLx keep the original hostname for certificate verification.
    let dir = tempfile::Builder::new().prefix("nt-").tempdir_in("/tmp")?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))?;
    let path = dir.path().join("db");
    let listener = UnixListener::bind(&path)?;
    let bridge = if ssh.is_null() {
        let remote = TcpStream::connect((host, port)).await?;
        tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                let _ = forward(stream, remote, pin).await;
            }
        })
    } else {
        let addr = (
            ssh["host"].as_str().ok_or("SSH 主机缺失")?,
            u16::try_from(ssh["port"].as_u64().ok_or("SSH 端口无效")?)?,
        );
        let peer = Peer(
            ssh["fingerprint"]
                .as_str()
                .ok_or("缺少 SSH 主机指纹")?
                .into(),
        );
        let mut session = client::connect(Arc::new(client::Config::default()), addr, peer).await?;
        let user = ssh["user"].as_str().ok_or("SSH 用户缺失")?;
        let secret = cfg["sshSecret"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("缺少 SSH 凭据")?;
        let result = match ssh["auth"].as_str() {
            Some("password") => session.authenticate_password(user, secret).await?,
            Some("key") => {
                let key = Arc::new(keys::decode_secret_key(secret, None)?);
                let hash = session.best_supported_rsa_hash().await?.flatten();
                session
                    .authenticate_publickey(user, PrivateKeyWithHashAlg::new(key, hash))
                    .await?
            }
            _ => return Err("SSH 认证方式无效".into()),
        };
        if !result.success() {
            return Err("SSH 认证失败".into());
        }
        let channel = session
            .channel_open_direct_tcpip(host, port.into(), "127.0.0.1", 0)
            .await?;
        tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                let _ = forward(stream, channel.into_stream(), pin).await;
            }
            drop(session);
        })
    };
    let mut abort = AbortOnDrop(Some(bridge));
    let conn = tokio::time::timeout(
        Duration::from_secs(10),
        MySqlConnection::connect_with(&options.socket(path)),
    )
    .await??;
    abort.0.take();
    Ok(conn)
}
struct AbortOnDrop(Option<tokio::task::JoinHandle<()>>);
impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(task) = self.0.take() {
            task.abort()
        }
    }
}
