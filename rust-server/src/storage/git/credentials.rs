use super::vault;
use serde_json::{json, Value};
use tokio::process::Command;

fn checked(input: &Value) -> Result<String, String> {
    let username = input["username"].as_str().unwrap_or("");
    let password = input["password"].as_str().unwrap_or("");
    if username.trim().is_empty()
        || username.contains(':')
        || password.is_empty()
        || [username, password]
            .iter()
            .any(|s| s.len() > 4096 || s.chars().any(char::is_control))
    {
        return Err("认证失败，请检查用户名及密码或令牌格式".into());
    }
    Ok(json!([username, password]).to_string())
}

// Bind each account to a single HTTP(S) origin as well as its opaque identifier.
// The URL sent by Git is checked separately by the one-shot helper.
fn origin(url: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "HTTP(S) 地址无效")?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.host().is_none()
        || parsed.port() == Some(0)
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("请填写有效的 HTTP 或 HTTPS 服务地址".into());
    }
    Ok(parsed.origin().ascii_serialization())
}

// Anonymous Git reads prove nothing about the supplied token. Only github.com
// has a known, fixed API endpoint here. Never infer one from a repository URL.
fn github_input(options: &Value) -> Option<(&str, &str)> {
    let input = &options["credentials"];
    if options["admin"] != true || options["probe"] == true || input["remember"] != true {
        return None;
    }
    let url = options["url"].as_str()?;
    let (host, _) = url.strip_prefix("https://")?.split_once('/')?;
    if !(host.eq_ignore_ascii_case("github.com") || host.eq_ignore_ascii_case("github.com:443"))
        || origin(url).ok()? != "https://github.com"
    {
        return None;
    }
    Some((input["username"].as_str()?.trim(), input["password"].as_str()?))
}

fn github_status(code: u16, login: Option<&str>, expected: &str) -> &'static str {
    match (code, login) {
        (401, _) => "invalid",
        (200, Some(name)) if !name.is_empty() => {
            if name.eq_ignore_ascii_case(expected) {
                "verified"
            } else {
                "invalid"
            }
        }
        _ => "unverified",
    }
}

pub(super) async fn anonymous_identity(options: &Value) -> Option<&'static str> {
    let (username, token) = github_input(options)?;
    let check = async {
        let response = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .ok()?
            .get("https://api.github.com/user")
            .header(reqwest::header::USER_AGENT, "Super-Toolbox")
            .header(reqwest::header::ACCEPT, "application/vnd.github+json")
            .bearer_auth(token)
            .send()
            .await
            .ok()?;
        let code = response.status().as_u16();
        if code != 200 {
            return Some(github_status(code, None, username));
        }
        let user = response.json::<Value>().await.ok()?;
        Some(github_status(code, user["login"].as_str(), username))
    };
    // A timeout, rate limit or unexpected response must not fail a completed Git operation.
    Some(check.await.unwrap_or("unverified"))
}

fn account_key(url: &str, id: &str) -> Result<String, String> {
    let id = uuid::Uuid::parse_str(id).map_err(|_| "账号标识无效")?;
    Ok(format!("https-account/{}/{id}", origin(url)?))
}

fn stored_pair(key: &str) -> Result<(String, String), String> {
    let data = vault::read(key).ok_or("认证失败，系统凭据已失效，请重新保存")?;
    serde_json::from_str(&data).map_err(|_| "认证失败，请重新保存凭据".into())
}

pub(super) fn manage(body: &Value) -> Result<Value, String> {
    let url = body["url"]
        .as_str()
        .filter(|s| {
            s.starts_with("https://")
                || (s.starts_with("http://")
                    && matches!(
                        body["action"].as_str(),
                        Some("accountAvailable" | "accountSave" | "accountDelete")
                    ))
        })
        .ok_or("此地址不支持该凭据操作")?;
    match body["action"].as_str() {
        Some("credentialSave") => vault::save(url, &checked(body)?)?,
        Some("credentialClear") => vault::clear(url)?,
        Some("legacyUser") => return Ok(json!(stored_pair(url).ok().map(|p| p.0))),
        Some("accountAvailable" | "accountSave" | "accountDelete" | "accountPromote") => {
            let key = account_key(url, body["id"].as_str().unwrap_or_default())?;
            match body["action"].as_str() {
                Some("accountAvailable") => return Ok(json!(vault::exists(&key))),
                Some("accountDelete") => {
                    if vault::exists(&key) {
                        vault::clear(&key)?
                    }
                }
                Some("accountPromote") => {
                    let (username, password) = stored_pair(url)?;
                    if body["username"] != username {
                        return Err("仓库凭据已变更，请刷新后重试".into());
                    }
                    vault::save(
                        &key,
                        &checked(&json!({"username":username,"password":password}))?,
                    )?;
                }
                _ => {
                    let mut input = body.clone();
                    if input["password"].as_str().unwrap_or_default().is_empty() {
                        input["password"] = json!(stored_pair(&key)?.1);
                    }
                    vault::save(&key, &checked(&input)?)?;
                }
            }
        }
        _ => return Err("未知凭据操作".into()),
    }
    Ok(json!({}))
}

// The helper is constant. No user data in the command line, shell source or repository config.
// Only answer Git's get operation for the exact requested endpoint. Disable other helpers on override.
const HELPER: &str = r#"!f() {
    test "$1" = get || exit 0
    p= h= r=
    while IFS= read -r line && test -n "$line"; do
        case "$line" in
            protocol=*) p=${line#protocol=} ;;
            host=*) h=${line#host=} ;;
            path=*) r=${line#path=} ;;
        esac
    done
    test "$p://$h/$r" = "$TOOLBOX_GIT_URL" || exit 1
    printf 'X-Request: %s\n' "$TOOLBOX_GIT_REQUEST" | curl -q -fsS --max-time 5 --noproxy '*' -H @- "$TOOLBOX_GIT_ENDPOINT" || exit 1
    if test -n "$TOOLBOX_GIT_HELPER"; then
        printf 'protocol=%s\nhost=%s\npath=%s\n\n' "$p" "$h" "$r" | git "credential-$TOOLBOX_GIT_HELPER" get
    fi
}; f"#;

// A one-shot loopback exchange keeps plaintext out of Git's environment (also inherited
// by hooks). The server exists only while the Git operation runs, including on timeout.
pub(super) struct Exchange {
    task: tokio::task::JoinHandle<()>,
    pending: std::sync::Arc<std::sync::Mutex<Option<String>>>,
}
impl Drop for Exchange {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Exchange {
    // A successful ls-remote can be anonymous. Check whether the helper
    // actually requested this exchange before reporting authentication.
    pub(super) fn used(&self) -> bool {
        self.pending.lock().unwrap().is_none()
    }
}

pub(super) async fn configure(
    cmd: &mut Command,
    options: &Value,
) -> Result<Option<Exchange>, String> {
    let url = options["url"].as_str().ok_or("缺少远端地址")?;
    let input = &options["credentials"];
    let secure = url.starts_with("https://");
    let admin = options["admin"] == true;
    let selection = options["selection"].as_str().unwrap_or("anonymous");
    let supplied = !input.is_null();
    if !secure && (supplied || selection != "anonymous") && options["insecureConfirmed"] != true {
        return Err("HTTP 认证需要先确认明文传输风险".into());
    }
    let probe = options["probe"] == true;
    let stored = if probe && admin && supplied && input["password"] == "" {
        // An edit may change the username while keeping the original account's password.
        let id = options["selection"].as_str().ok_or("请选择账号")?;
        let (_, password) = stored_pair(&account_key(url, id)?)?;
        Some(checked(
            &json!({"username": input["username"], "password": password}),
        )?)
    } else if supplied {
        Some(checked(input)?)
    } else if admin {
        match selection {
            "anonymous" | "system" => None,
            "legacy" if secure => Some(vault::read(url).ok_or("认证失败，原地址凭据已失效")?),
            id => Some(
                vault::read(&account_key(url, id)?)
                    .ok_or("认证失败，指定账号的系统凭据已失效，请重新保存")?,
            ),
        }
    } else {
        None
    };
    // Only the explicitly selected whitelisted system helper may be consulted.
    // Use the same URL gate and one-shot signal so anonymous reads never bind it.
    let (response, helper) = if let Some(data) = stored {
        let (username, password): (String, String) =
            serde_json::from_str(&data).map_err(|_| "认证失败，请重新保存凭据")?;
        (format!("username={username}\npassword={password}\n"), "")
    } else if admin && selection == "system" {
        let helper = options["systemHelper"].as_str().unwrap_or_default();
        if !matches!(
            helper,
            "osxkeychain" | "manager" | "manager-core" | "libsecret" | "cache"
        ) {
            return Err("认证失败，未配置支持的系统凭据管理器".into());
        }
        (String::new(), helper)
    } else {
        return Ok(None);
    };
    use axum::{
        http::{HeaderMap, StatusCode},
        routing::get,
        Router,
    };
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| "认证失败，无法建立本机凭据通道")?;
    let addr = listener
        .local_addr()
        .map_err(|_| "认证失败，无法读取凭据通道地址")?;
    let token = uuid::Uuid::new_v4().to_string();
    cmd.env("TOOLBOX_GIT_URL", url.trim_end_matches('/'))
        .env("TOOLBOX_GIT_REQUEST", &token)
        .env("TOOLBOX_GIT_HELPER", helper)
        .env("TOOLBOX_GIT_ENDPOINT", format!("http://{addr}/git"))
        .args([
            "-c",
            "credential.helper=",
            "-c",
            "credential.useHttpPath=true",
            "-c",
            &format!("credential.helper={HELPER}"),
        ]);
    let response = std::sync::Arc::new(std::sync::Mutex::new(Some(response)));
    let pending = response.clone();
    let app = Router::new().route(
        "/git",
        get(move |headers: HeaderMap| {
            let response = response.clone();
            let valid = headers
                .get("x-request")
                .is_some_and(|s| s == token.as_str());
            async move {
                if !valid {
                    return Err(StatusCode::NOT_FOUND);
                }
                response
                    .lock()
                    .unwrap()
                    .take()
                    .map(|s| ([("cache-control", "no-store")], s))
                    .ok_or(StatusCode::GONE)
            }
        }),
    );
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Ok(Some(Exchange { task, pending }))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn github_identity_is_opt_in_and_limited_to_first_party_https() {
        let mut request = json!({
            "url": "https://github.com/owner/repo.git", "admin": true,
            "credentials": {"username":"demo", "password":"fixture", "remember":true}
        });
        assert!(github_input(&request).is_some());
        request["url"] = json!("https://GITHUB.COM:443/owner/repo.git");
        assert!(github_input(&request).is_some());
        request["credentials"]["remember"] = json!(false);
        assert!(github_input(&request).is_none());
        request["credentials"]["remember"] = json!(true);
        request["probe"] = json!(true);
        assert!(github_input(&request).is_none());
        request["probe"] = json!(false);
        request["admin"] = json!(false);
        assert!(github_input(&request).is_none());
        request["admin"] = json!(true);
        for url in [
            "http://github.com/o/r",
            "https://github.com:444/o/r",
            "https://github.com.example.org/o/r",
            "https://github.com@example.org/o/r",
            "https://enterprise.example.org/o/r",
        ] {
            request["url"] = json!(url);
            assert!(github_input(&request).is_none());
        }
    }

    #[test]
    fn github_identity_preserves_uncertain_results() {
        assert_eq!(github_status(200, Some("Demo"), "demo"), "verified");
        assert_eq!(github_status(200, Some("other"), "demo"), "invalid");
        assert_eq!(github_status(401, None, "demo"), "invalid");
        for code in [200, 302, 403, 429, 502] {
            assert_eq!(github_status(code, None, "demo"), "unverified");
        }
    }

    #[test]
    fn service_identity_is_scoped() {
        let id = uuid::Uuid::new_v4().to_string();
        let key = |url| account_key(url, &id).unwrap();
        assert_eq!(
            key("https://EXAMPLE.org:443/a.git"),
            key("https://example.org/b.git")
        );
        assert_ne!(
            key("https://example.org/a"),
            key("https://example.org:8443/a")
        );
        assert_ne!(
            key("https://example.org/a"),
            key("https://sub.example.org/a")
        );
        assert_eq!(key("http://example.org"), key("http://EXAMPLE.org:80/b"));
        assert_ne!(key("http://example.org"), key("https://example.org"));
        assert_ne!(
            key("http://example.org:443"),
            key("https://example.org:443")
        );
        assert!(account_key("http://example.org:0", &id).is_err());
        assert!(account_key("ftp://example.org", &id).is_err());
        assert!(account_key("https://user@example.org", &id).is_err());
    }
    #[test]
    fn rejects_injected_fields() {
        for key in ["username", "password"] {
            let mut input = json!({"username":"test","password":"abc"});
            input[key] = json!("test\nhost=other");
            assert!(checked(&input).is_err());
        }
    }
}
