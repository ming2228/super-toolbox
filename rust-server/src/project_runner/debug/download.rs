use super::{dependency, json, source, Arc, BTreeMap, Duration, LazyLock, Mutex, Path, PathBuf, Reply, Snapshot, Value};
use crate::project_runner::process::command;
use std::process::Stdio;
use tokio::{io::{AsyncRead, AsyncReadExt}, sync::watch};

type Outcome = Result<(), String>;
type Jobs = BTreeMap<PathBuf, watch::Receiver<Option<Outcome>>>;
static JOBS: LazyLock<Mutex<Jobs>> = LazyLock::new(Default::default);

pub(super) async fn handle(
    snap: Arc<Snapshot>,
    class: String,
    cp: String,
    jdk: Option<PathBuf>,
    mvn: Option<PathBuf>,
    download: bool,
) -> Reply {
    let dependency = tokio::task::spawn_blocking(move || {
        dependency::resolve(&cp, &class).map(|dep| (dep, class))
    }).await.map_err(|_| "无法检查当前依赖".to_string())??;
    let (Some(dep), class) = dependency else {
        return if download {
            Err("当前类不属于可确认版本的 Maven 依赖".into())
        } else {
            Ok(Value::Null)
        };
    };
    let source_file = dep.jar.with_file_name(format!("{}-sources.jar",
        dep.jar.file_stem().and_then(|s| s.to_str()).ok_or("依赖文件名无效")?));
    let exists = source_file.try_exists().map_err(|_| "无法检查源码文件")?;
    if !download {
        if exists {
            return Err("本地已有对应源码包，但无法读取该类，请检查源码内容或版本".into());
        }
        return Ok(json!({"coordinate":dep.coordinate}));
    }
    if exists {
        return verify(dep.jar, class).await;
    }
    let jdk = jdk.ok_or("当前调试环境未绑定 JDK")?;
    let mvn = mvn.ok_or("请先为当前项目配置 Maven 并重新启动调试")?;
    if !snap.missing_build.is_empty() {
        return Err("请先补齐编译环境变量".into());
    }
    let jar = dep.jar;
    let key = jar.clone();
    shared(key, async move {
        if source_file.is_file() {
            return Ok(());
        }
        run(&snap, &jdk, &mvn, &dep.coordinate).await
    }).await?;
    verify(jar, class).await
}

// Each caller may be looking at a different class from the same dependency.
async fn verify(jar: PathBuf, class: String) -> Reply {
    tokio::task::spawn_blocking(move || {
        let class = class.split('$').next().unwrap();
        let path = class.replace('.', "/") + ".java";
        let cp = std::env::join_paths([jar]).map_err(|_| "依赖路径无效")?;
        source::verify_dependency(class, &path, cp.to_str().ok_or("依赖路径无效")?)?;
        Ok(json!(true))
    }).await.map_err(|_| "源码检查被中断".to_string())?
}

// A client switching frames or disconnecting must not cancel another client's transfer.
async fn shared(key: PathBuf, task: impl std::future::Future<Output = Outcome> + Send + 'static) -> Outcome {
    let mut rx = {
        let mut jobs = JOBS.lock().unwrap();
        if let Some(rx) = jobs.get(&key) {
            rx.clone()
        } else {
            if jobs.len() >= 4 {
                return Err("正在下载其他源码包，请稍后再试".into());
            }
            let (tx, rx) = watch::channel(None);
            jobs.insert(key.clone(), rx.clone());
            tokio::spawn(async move {
                let result = tokio::spawn(task).await.unwrap_or_else(|_| Err("下载任务中断".into()));
                let mut jobs = JOBS.lock().unwrap();
                jobs.remove(&key);
                tx.send_replace(Some(result));
            });
            rx
        }
    };
    let result = rx.wait_for(Option::is_some).await.map_err(|_| "下载任务中断")?;
    result.clone().unwrap()
}

fn failure(output: &str) -> &'static str {
    let text = output.to_ascii_lowercase();
    let status = |code| text.split(|c: char| !c.is_ascii_digit()).any(|s| s == code);
    if status("401") || status("403") || text.contains("not authorized")
        || text.contains("authentication failed") {
        "仓库认证或授权失败，请检查当前 Maven settings.xml 中的凭据与权限"
    } else if text.contains("offline mode") || text.contains("is offline") {
        "Maven 当前为离线模式，请检查设置后重试"
    } else if text.contains("could not find artifact") || text.contains("was not found")
        || status("404") {
        "仓库未找到该版本的源码包，请检查仓库配置或确认是否已发布源码"
    } else {
        "Maven 下载失败，请检查网络、镜像、项目配置及仓库可用性"
    }
}

// Drain both pipes to avoid blocking Maven. Never forward its settings, URLs or logs.
async fn tail(mut reader: impl AsyncRead + Unpin) -> Vec<u8> {
    let mut buf = [0u8; 8192];
    let mut out = Vec::new();
    while let Ok(n) = reader.read(&mut buf).await {
        if n == 0 { break; }
        if out.len() + n > 65536 {
            out.drain(..8192);
        }
        out.extend_from_slice(&buf[..n]);
    }
    out
}

async fn run(s: &Snapshot, jdk: &Path, mvn: &Path, coordinate: &str) -> Outcome {
    source::safe(&s.root, &s.root)?;
    let c = &s.config;
    let mut cmd = command(mvn, jdk, Some(mvn));
    cmd.current_dir(&s.root)
        .envs(&c.build_env)
        .env("MAVEN_SKIP_RC", "1")
        .args(["-B", "-ntp", "-nsu", "-Dstyle.color=never"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if !c.settings.is_empty() {
        cmd.arg("-s").arg(&c.settings);
    }
    if !c.profile.is_empty() {
        cmd.arg("-P").arg(&c.profile);
    }
    if c.module == "." {
        cmd.arg("-N");
    } else {
        cmd.arg("-pl").arg(&c.module);
    }
    cmd.arg("org.apache.maven.plugins:maven-dependency-plugin:3.1.2:get")
        .arg(format!("-Dartifact={coordinate}:jar:sources"))
        .arg("-Dtransitive=false");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    #[cfg(windows)]
    let mut child = cmd.spawn().map_err(|_| "无法启动当前 Maven，请检查 JDK 和 Maven 配置")?;
    #[cfg(unix)]
    let (mut child, group) = crate::project_runner::process::spawn_guarded(cmd)
        .map_err(|_| "无法启动或守护当前 Maven，请检查 JDK 和 Maven 配置")?;
    #[cfg(windows)]
    let _job = crate::project_runner::windows_job::attach(&child)
        .map_err(|_| "无法建立下载进程守护")?;
    let stdout = tail(child.stdout.take().unwrap());
    let stderr = tail(child.stderr.take().unwrap());
    let finished = tokio::time::timeout(Duration::from_secs(110), async {
        let wait = async {
            let status = child.wait().await;
            #[cfg(unix)]
            drop(group);
            status
        };
        tokio::join!(wait, stdout, stderr)
    }).await;
    let Ok((status, mut out, err)) = finished else {
        let _ = child.start_kill();
        return Err("源码下载超时，请检查网络或仓库后重试".into());
    };
    if !status.map_err(|_| "无法读取 Maven 退出状态")?.success() {
        out.extend(err);
        return Err(failure(&String::from_utf8_lossy(&out)).into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shares_one_transfer_and_releases_failed_jobs() {
        let key = PathBuf::from("shared-test.jar");
        let first = shared(key.clone(), async {
            tokio::task::yield_now().await;
            Err("offline".into())
        });
        let second = shared(key.clone(), async { panic!("duplicate download") });
        let (a, b) = tokio::join!(biased; first, second);
        assert_eq!(a.unwrap_err(), "offline");
        assert_eq!(b.unwrap_err(), "offline");
        assert!(shared(key, async { Ok(()) }).await.is_ok());
    }

    #[test]
    fn errors_do_not_pass_through_repository_details() {
        let message = failure("Authentication failed secret@example.com 401");
        assert!(message.contains("认证") && !message.contains("secret"));
        assert!(failure("Could not find artifact a:b:jar:sources:1").contains("未找到"));
        assert!(failure("offline mode").contains("离线"));
    }
}
