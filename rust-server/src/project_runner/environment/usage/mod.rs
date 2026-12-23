//! The probe is read-only. A failed or expired probe must never lead to deletion.
use std::{
    collections::BTreeMap,
    io,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

#[cfg(any(target_os = "linux", all(test, target_os = "macos")))]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

struct Occupant {
    pid: u32,
    name: String,
}

const TIMEOUT: Duration = Duration::from_secs(12);
pub(super) const RETRY: &str = "项目或环境正在更新，未删除任何文件。请重新检查占用";
const FAILED: &str = "无法完成外部占用检测，未删除任何文件。请检查服务端的进程访问权限后重试";
const EXPIRED: &str = "占用检测超时，未删除任何文件。请重试";

// Keep the capability local to this deletion attempt. Recheck its path and age
// after acquiring both the project and registry locks.
pub(super) struct Checked {
    path: PathBuf,
    completed: Instant,
}

impl Checked {
    pub(super) fn verify(&self, directory: &Path) -> Result<(), String> {
        if self.path != directory || self.completed.elapsed() > Duration::from_secs(1) {
            return Err(EXPIRED.into());
        }
        Ok(())
    }
}

pub(super) async fn check(directory: PathBuf) -> Result<Checked, String> {
    let result = tokio::time::timeout(TIMEOUT, inspect(&directory))
        .await
        .map_err(|_| EXPIRED)?;
    #[cfg(windows)]
    if result.as_ref().is_err_and(|e| {
        e.raw_os_error() == Some(windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION as i32)
    }) {
        return Err(
            "安装目录被其他程序锁定，无法确定进程，未删除任何文件。请关闭相关终端或程序后重试"
                .into(),
        );
    }
    ensure_idle(result)?;
    Ok(Checked {
        path: directory,
        completed: Instant::now(),
    })
}

fn ensure_idle(result: io::Result<Vec<Occupant>>) -> Result<(), String> {
    let mut processes = BTreeMap::new();
    for occupant in result.map_err(|_| FAILED)? {
        let name: String = occupant
            .name
            .chars()
            .filter(|c| !c.is_control())
            .take(80)
            .collect();
        let name = name.trim();
        processes.entry(occupant.pid).or_insert_with(|| {
            if name.is_empty() {
                "未知程序".to_owned()
            } else {
                name.to_owned()
            }
        });
    }
    if processes.is_empty() {
        return Ok(());
    }
    let mut names = processes
        .iter()
        .take(6)
        .map(|(pid, name)| format!("{name}（PID {pid}）"))
        .collect::<Vec<_>>()
        .join("、");
    if processes.len() > 6 {
        names.push_str(&format!("等 {} 个进程", processes.len()));
    }
    Err(format!(
        "{names} 正在使用此安装目录，未删除任何文件。请关闭相关程序后重试"
    ))
}

#[cfg(target_os = "macos")]
use macos::inspect;

#[cfg(any(target_os = "linux", windows))]
async fn inspect(path: &Path) -> io::Result<Vec<Occupant>> {
    #[cfg(target_os = "linux")]
    use linux as platform;
    #[cfg(windows)]
    use windows as platform;
    let directory = path.to_owned();
    tokio::task::spawn_blocking(move || platform::inspect(&directory))
        .await
        .map_err(io::Error::other)?
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
async fn inspect(_: &Path) -> io::Result<Vec<Occupant>> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn external_process_holding_a_jar_blocks_until_it_exits() {
        use std::{fs, process::Command};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("Maven 测试");
        fs::create_dir_all(root.join("lib")).unwrap();
        let jar = root.join("lib/maven-core.jar");
        fs::write(&jar, "fixture").unwrap();
        let mut holder = Command::new("sleep")
            .arg("30")
            .stdin(fs::File::open(&jar).unwrap())
            .spawn()
            .unwrap();
        let pid = holder.id();
        let result = check(root.clone()).await;
        let _ = holder.kill();
        holder.wait().unwrap();
        let error = result.err().expect("held file must block deletion");
        assert!(
            error.contains("sleep") && error.contains(&format!("PID {pid}")),
            "{error}"
        );
        assert!(jar.is_file());
        check(root).await.unwrap();
    }

    #[test]
    fn failures_and_expired_results_are_not_idle() {
        assert!(ensure_idle(Ok(vec![])).is_ok());
        assert!(ensure_idle(Err(io::ErrorKind::PermissionDenied.into())).is_err());
        let mut checked = Checked {
            path: "first".into(),
            completed: Instant::now(),
        };
        assert!(checked.verify(Path::new("second")).is_err());
        checked.completed -= TIMEOUT;
        assert!(checked.verify(Path::new("first")).is_err());
    }

    #[test]
    fn one_line_per_process_without_control_characters() {
        let result = ensure_idle(Ok(vec![
            Occupant {
                pid: 10,
                name: "java\n".into(),
            },
            Occupant {
                pid: 10,
                name: "java".into(),
            },
            Occupant {
                pid: 20,
                name: "idea".into(),
            },
        ]))
        .unwrap_err();
        assert_eq!(result.matches("PID 10").count(), 1);
        assert!(result.contains("idea（PID 20）") && !result.contains('\n'));
    }
}
