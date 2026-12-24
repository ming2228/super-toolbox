//! Exercise the options used by the repository tools without touching the user's repositories.
use super::{super::scan, download};
use serde::Serialize;
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::{Duration, SystemTime},
};
use tokio::{io::AsyncReadExt, process::Command, sync::Mutex, time::timeout};

#[derive(Clone, Debug, Serialize)]
pub(super) struct Report {
    pub(super) version: String,
    pub(super) capabilities: Vec<String>,
}

fn stub(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        // This launcher opens Apple's installer on machines without developer tools.
        use std::os::unix::fs::MetadataExt;
        if let (Ok(meta), Ok(stub)) = (path.metadata(), fs::metadata("/usr/bin/git")) {
            return (meta.dev(), meta.ino()) == (stub.dev(), stub.ino());
        }
    }
    let _ = path;
    false
}

pub(super) fn resolve_launcher(path: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    if stub(path) {
        for real in [
            "/Library/Developer/CommandLineTools/usr/bin/git",
            "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
        ]
        .map(PathBuf::from)
        {
            if real.is_file() && !stub(&real) {
                return real;
            }
        }
    }
    path.to_owned()
}

pub(super) fn candidates() -> Vec<PathBuf> {
    let mut dirs = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .take(512)
        .collect::<Vec<_>>();
    #[cfg(unix)]
    {
        dirs.extend(
            [
                "/opt/homebrew/bin",
                "/usr/local/bin",
                "/usr/bin",
                "/bin",
                "/opt/local/bin",
            ]
            .map(PathBuf::from),
        );
        if let Some(home) = env::var_os("HOME") {
            dirs.push(PathBuf::from(home).join(".local/bin"));
        }
    }
    #[cfg(target_os = "macos")]
    dirs.extend(
        [
            "/Library/Developer/CommandLineTools/usr/bin",
            "/Applications/Xcode.app/Contents/Developer/usr/bin",
            "/Applications/GitHub Desktop.app/Contents/Resources/app/git/bin",
            "/usr/local/git/bin",
        ]
        .map(PathBuf::from),
    );
    #[cfg(windows)]
    {
        for root in [
            "ProgramFiles",
            "ProgramW6432",
            "ProgramFiles(x86)",
            "LOCALAPPDATA",
            "USERPROFILE",
        ]
        .into_iter()
        .filter_map(env::var_os)
        .map(PathBuf::from)
        {
            for sub in ["Git/cmd", "Programs/Git/cmd", "scoop/apps/git/current/cmd"] {
                dirs.push(root.join(sub));
            }
        }
    }
    let mut paths = Vec::new();
    for dir in dirs {
        let file = dir.join(if cfg!(windows) { "git.exe" } else { "git" });
        if !scan::local(&file) || !file.is_file() || stub(&file) {
            continue;
        }
        let path = scan::normalize(&file);
        if scan::local(&path) && !paths.contains(&path) {
            paths.push(path);
        }
        if paths.len() >= 32 {
            break;
        }
    }
    paths
}

#[derive(PartialEq, Eq)]
struct Fingerprint {
    file: PathBuf,
    size: u64,
    modified: SystemTime,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

fn fingerprint(path: &Path) -> Result<Fingerprint, String> {
    if !scan::local(path) {
        return Err("请选择本机的 Git 可执行文件".into());
    }
    let file = scan::normalize(path);
    if !scan::local(&file) || !file.is_file() {
        return Err("Git 可执行文件不存在或无法访问".into());
    }
    if stub(&file) {
        return Err("请选择开发者工具目录中的 Git 或下载便携版 Git".into());
    }
    let meta = file.metadata().map_err(|_| "无法读取 Git 可执行文件")?;
    Ok(Fingerprint {
        file,
        size: meta.len(),
        modified: meta.modified().map_err(|_| "无法读取 Git 修改时间")?,
        #[cfg(unix)]
        identity: {
            use std::os::unix::fs::MetadataExt;
            (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec())
        },
    })
}

pub(super) async fn detect(executable: &Path, refresh: bool) -> Result<Report, String> {
    struct Cached {
        key: Fingerprint,
        result: Result<Report, String>,
        checked: std::time::Instant,
    }
    static CACHE: Mutex<Vec<Cached>> = Mutex::const_new(Vec::new());
    let resolved = resolve_launcher(executable);
    let executable = resolved.as_path();
    let key = fingerprint(executable)?;
    {
        let mut cache = CACHE.lock().await;
        if !refresh {
            if let Some(hit) = cache.iter().find(|e| {
                e.key == key && (e.result.is_ok() || e.checked.elapsed() < Duration::from_secs(60))
            }) {
                return hit.result.clone();
            }
        }
        cache.retain(|e| e.key.file != key.file);
    }
    let report = timeout(Duration::from_secs(15), inspect(executable))
        .await
        .unwrap_or_else(|_| Err("Git 能力检测超时".into()));
    if fingerprint(executable)? != key {
        return Err("检测时 Git 可执行文件发生变化，请重新检测".into());
    }
    let mut cache = CACHE.lock().await;
    cache.truncate(63);
    cache.retain(|e| e.key.file != key.file);
    cache.insert(
        0,
        Cached {
            key,
            result: report.clone(),
            checked: std::time::Instant::now(),
        },
    );
    report
}

struct Probe<'a> {
    program: &'a Path,
    dir: tempfile::TempDir,
    env: Vec<(String, std::ffi::OsString)>,
}

impl Probe<'_> {
    async fn run(&self, args: &[&str]) -> Result<String, String> {
        let dir = self.dir.path();
        let mut cmd = Command::new(self.program);
        cmd.current_dir(dir)
            .env_clear()
            .envs(self.env.clone())
            .env("HOME", dir)
            .env("USERPROFILE", dir)
            .env("XDG_CONFIG_HOME", dir)
            .env("TMPDIR", dir)
            .env("TMP", dir)
            .env("TEMP", dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", dir.join("empty"))
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_TEMPLATE_DIR", dir.join("template"))
            .env("GIT_DIR", dir.join(".git"))
            .env("GIT_WORK_TREE", dir)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("LC_ALL", "C")
            .args([
                "-c",
                "core.hooksPath=.git/disabled-hooks",
                "-c",
                "user.name=Probe",
                "-c",
                "user.email=probe@example.invalid",
            ])
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd.spawn().map_err(|_| "无法运行所选的 Git")?;
        let mut stdout = child.stdout.take().ok_or("无法读取 Git 输出")?.take(65536);
        let mut data = Vec::new();
        stdout
            .read_to_end(&mut data)
            .await
            .map_err(|_| "无法读取 Git 输出")?;
        if data.len() == 65536 || !child.wait().await.is_ok_and(|s| s.success()) {
            return Err(format!("Git {} 检测失败", args[0]));
        }
        Ok(String::from_utf8_lossy(&data).trim().to_owned())
    }

    async fn supports(&self, commands: &[&[&str]]) -> bool {
        for args in commands {
            if self.run(args).await.is_err() {
                return false;
            }
        }
        true
    }
}

fn parse_version(output: &str) -> Option<String> {
    static VERSION: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^git version ([0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4})(?:\.windows\.([1-9][0-9]{0,4}))?(?:\.| |$)").unwrap()
    });
    let parts = VERSION.captures(output)?;
    // MinGit omits .windows.1 from its filename but numbers subsequent builds.
    Some(match parts.get(2).map(|m| m.as_str()) {
        None | Some("1") => parts[1].to_owned(),
        Some(build) => format!("{}.{build}", &parts[1]),
    })
}

async fn inspect(program: &Path) -> Result<Report, String> {
    let dir = tempfile::Builder::new()
        .prefix("git-probe-")
        .tempdir()
        .map_err(|_| "无法创建 Git 检测目录")?;
    fs::create_dir(dir.path().join("template")).map_err(|_| "无法创建 Git 检测模板")?;
    let mut vars = ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "PATH"]
        .into_iter()
        .filter_map(|key| env::var_os(key).map(|v| (key.to_owned(), v)))
        .collect::<Vec<_>>();
    if let Some(root) = program.parent().and_then(Path::parent) {
        vars.extend(download::portable_env(root));
    }
    let p = Probe {
        program,
        dir,
        env: vars,
    };
    let version = parse_version(&p.run(&["--version"]).await?).ok_or("无法识别 Git 版本")?;
    let mut report = Report {
        version,
        capabilities: Vec::new(),
    };
    p.run(&["init", "-q"]).await?;
    let sample = p.dir.path().join("sample");
    fs::write(&sample, b"base").map_err(|_| "无法创建 Git 检测文件")?;
    p.run(&["add", "sample"]).await?;
    p.run(&["commit", "-qm", "base"]).await?;

    let caps = &mut report.capabilities;
    if p.supports(&[
        &["status", "--porcelain=v2", "-z"],
        &["worktree", "list", "--porcelain", "-z"],
        &["log", "-1", "--format=%H"],
        &["branch", "--show-current"],
    ])
    .await
    {
        caps.push("basic".into());
    }
    if p.run(&["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .await
        .is_ok_and(|s| Path::new(&s).is_absolute())
    {
        caps.push("absolute".into());
    }
    if p.supports(&[
        &["branch", "probe-target"],
        &["switch", "--no-overwrite-ignore", "--", "probe-target"],
    ])
    .await
    {
        caps.push("switch".into());
    }
    if p.supports(&[&[
        "restore",
        "--source=HEAD",
        "--staged",
        "--worktree",
        "--",
        "sample",
    ]])
    .await
    {
        caps.push("restore".into());
    }
    if p.supports(&[
        &[
            "merge-tree",
            "--write-tree",
            "--no-messages",
            "HEAD",
            "HEAD",
        ],
        &[
            "merge",
            "--no-overwrite-ignore",
            "--no-edit",
            "--no-autostash",
            "--no-squash",
            "--commit",
            "--",
            "HEAD",
        ],
    ])
    .await
    {
        caps.push("merge".into());
    }
    fs::write(&sample, b"next").map_err(|_| "无法写入 Git 检测文件")?;
    fs::write(p.dir.path().join(".git/paths"), b"sample\0").map_err(|_| "无法创建 Git 路径列表")?;
    if p.supports(&[
        &[
            "--literal-pathspecs",
            "add",
            "-A",
            "--pathspec-from-file=.git/paths",
            "--pathspec-file-nul",
        ],
        &[
            "--literal-pathspecs",
            "reset",
            "--quiet",
            "--pathspec-from-file=.git/paths",
            "--pathspec-file-nul",
        ],
    ])
    .await
    {
        caps.push("commit".into());
    }
    if p.supports(&[
        &[
            "merge-tree",
            "--write-tree",
            "--no-messages",
            "--merge-base=HEAD",
            "HEAD",
            "HEAD",
        ],
        &["stash", "push", "--include-untracked"],
        &["stash", "apply", "--index", "stash@{0}"],
        &["commit", "-qam", "next"],
        &["reset", "--hard", "HEAD^"],
        &[
            "cherry-pick",
            "--no-edit",
            "--no-rerere-autoupdate",
            "ORIG_HEAD",
        ],
    ])
    .await
    {
        caps.push("mergeBase".into());
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_vendor_versions_only_from_git() {
        assert_eq!(
            parse_version("git version 2.50.1 (Apple Git-155)").as_deref(),
            Some("2.50.1")
        );
        assert_eq!(
            parse_version("git version 2.56.1.windows.1").as_deref(),
            Some("2.56.1")
        );
        assert_eq!(
            parse_version("git version 2.56.1.windows.2").as_deref(),
            Some("2.56.1.2")
        );
        for value in ["version 2.50.1", "git version 2", "git version 2.50.1x"] {
            assert!(parse_version(value).is_none());
        }
    }

    #[tokio::test]
    async fn real_git_uses_an_isolated_repository() {
        let Some(path) = candidates().into_iter().next() else {
            return;
        };
        let report = detect(&path, true).await.unwrap();
        assert!(
            report.capabilities.iter().any(|s| s == "basic"),
            "{report:?}"
        );
        let cached = detect(&path, false).await.unwrap();
        assert_eq!(cached.capabilities, report.capabilities);
        eprintln!("{report:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cache_invalidates_after_a_launcher_replacement() {
        use std::os::unix::fs::PermissionsExt;
        let Some(real) = candidates().into_iter().next() else {
            return;
        };
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("git");
        fs::write(&path, format!("#!/bin/sh\nexec {:?} \"$@\"\n", real)).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        detect(&path, false).await.unwrap();
        fs::write(&path, b"#!/bin/sh\nexit 1\n").unwrap();
        assert!(detect(&path, false).await.is_err());
    }
}
