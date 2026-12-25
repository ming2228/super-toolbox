use super::{vault, Input, Manager, Projects};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Directory {
    path: PathBuf,
    #[serde(default, rename = "trustSubdirectories")]
    trust_subdirectories: bool,
    // Only old trust files carry preselected projects.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    projects: BTreeSet<PathBuf>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Trust {
    pub(super) revision: String,
    directories: Vec<Directory>,
    #[serde(default)]
    known: BTreeSet<PathBuf>,
    #[serde(default)]
    sidebars: BTreeMap<String, BTreeSet<PathBuf>>,
}
impl Default for Trust {
    fn default() -> Self {
        Self {
            revision: uuid::Uuid::new_v4().to_string(),
            directories: vec![],
            known: Default::default(),
            sidebars: Default::default(),
        }
    }
}
impl Trust {
    pub(super) fn initial(roots: &BTreeSet<PathBuf>) -> Self {
        let directories = roots
            .iter()
            .map(|path| Directory {
                path: path.clone(),
                trust_subdirectories: false,
                projects: BTreeSet::from([path.clone()]),
            })
            .collect();
        Self {
            directories,
            ..Default::default()
        }
    }
    fn legacy(&self) -> BTreeSet<PathBuf> {
        self.directories
            .iter()
            .flat_map(|d| d.projects.iter().cloned())
            .collect()
    }
    pub(super) fn paths(&self) -> Vec<(PathBuf, bool)> {
        self.directories
            .iter()
            .map(|d| (d.path.clone(), d.trust_subdirectories))
            .collect()
    }
    // Explicit nested directories are scan boundaries, so the closest rule wins.
    pub(super) fn reconcile(&mut self) -> BTreeSet<PathBuf> {
        let mut rules = BTreeMap::new();
        for d in &mut self.directories {
            // Legacy collections could contain selected descendants even without
            // an explicit trustSubdirectories grant. Only keep exact selections.
            d.projects.retain(|p| p == &d.path);
            rules.insert(d.path.as_path(), d.trust_subdirectories);
        }
        self.known.retain(|root| {
            root.ancestors()
                .find_map(|path| rules.get(path).map(|recursive| path == root || *recursive))
                .unwrap_or(false)
        });
        let roots = self.roots();
        for sidebar in self.sidebars.values_mut() {
            sidebar.retain(|r| roots.contains(r));
        }
        roots
    }
    pub(super) fn roots(&self) -> BTreeSet<PathBuf> {
        let mut roots = self.legacy();
        roots.extend(self.known.iter().cloned());
        roots
    }
    pub(super) fn visible(&self, owner: &str, root: &Path) -> bool {
        self.sidebars.get(owner).map_or_else(
            || self.directories.iter().any(|d| d.projects.contains(root)),
            |sidebar| sidebar.contains(root),
        )
    }
    pub(super) fn set_visible(&mut self, owner: &str, root: PathBuf, visible: bool) {
        if !self.sidebars.contains_key(owner) {
            self.sidebars.insert(owner.into(), self.legacy());
        }
        let sidebar = self.sidebars.get_mut(owner).unwrap();
        if visible {
            self.known.insert(root.clone());
            sidebar.insert(root);
        } else {
            sidebar.remove(&root);
        }
    }
    pub(super) fn view(&self, desktop: bool) -> Value {
        json!({"desktop":desktop,"revision":self.revision,"directories":self.directories.iter().map(|d| json!({"path":d.path,"trustSubdirectories":d.trust_subdirectories})).collect::<Vec<_>>()})
    }
}

#[cfg(windows)]
fn local_drive(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let Prefix::Disk(letter) = prefix.kind() else {
        return false;
    };
    let drive = [letter as u16, b':' as u16, b'\\' as u16, 0];
    // Removable, fixed and RAM disks. Do not probe network shares.
    matches!(unsafe { GetDriveTypeW(drive.as_ptr()) }, 2 | 3 | 6)
}

// This endpoint lists names only. Never inspect grandchildren to guess
// whether a folder is expandable, or change the saved trust list.
pub(super) fn browse(root: PathBuf) -> Result<Value, String> {
    if root.as_os_str().is_empty() {
        let mut nodes = Vec::new();
        if let Some(home) =
            std::env::home_dir().filter(|p| p.parent().is_some() && p.to_str().is_some())
        {
            nodes.push(json!({"name":"主目录","path":home}));
        }
        #[cfg(not(windows))]
        nodes.push(json!({"name":"/","path":"/"}));
        #[cfg(windows)]
        for letter in 'A'..='Z' {
            let drive = format!("{letter}:\\");
            if local_drive(Path::new(&drive)) {
                nodes.push(json!({"name":drive,"path":drive}));
            }
        }
        return Ok(Value::Array(nodes));
    }
    #[cfg(windows)]
    if !local_drive(&root) {
        return Err("请选择本机磁盘目录".into());
    }
    if !root.is_absolute()
        || root
            .components()
            .any(|c| c == std::path::Component::ParentDir)
        || !root.symlink_metadata().is_ok_and(|m| m.is_dir())
    {
        return Err("目录不存在或不可访问".into());
    }
    let mut names = Vec::new();
    for entry in fs::read_dir(&root).map_err(|_| "无权读取该目录或目录不可用")? {
        let entry = entry.map_err(|_| "目录读取失败，请重试")?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.starts_with('.') || !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        if names.len() >= 4096 {
            return Err("子目录过多，请直接输入路径".into());
        }
        names.push(name);
    }
    names.sort_by_cached_key(|name| name.to_lowercase());
    Ok(Value::Array(
        names
            .into_iter()
            .map(|name| json!({"path":root.join(&name),"name":name}))
            .collect(),
    ))
}

fn directory(path: &Path) -> Result<PathBuf, String> {
    let expanded = if let Ok(tail) = path.strip_prefix("~") {
        std::env::home_dir().ok_or("无法确定用户主目录")?.join(tail)
    } else {
        path.to_owned()
    };
    if !expanded.is_absolute() {
        return Err("请填写绝对路径或以 ~/ 开头的路径".into());
    }
    let root = expanded
        .canonicalize()
        .map_err(|_| "目录不存在或不可访问")?;
    if !root.is_dir() || root.parent().is_none() || root.to_str().is_none() {
        return Err("请选择可用的本地目录，不支持文件或磁盘根目录".into());
    }
    Ok(root)
}
pub(super) fn pom(root: &Path) -> bool {
    super::files::exists(&root.join("pom.xml"), false).unwrap_or(false)
}

impl Manager {
    pub(super) fn trust_file(&self) -> PathBuf {
        self.file.with_file_name("java-trust.v1.enc")
    }
    pub(super) async fn change(&self, action: &str, input: Input) -> Result<Value, String> {
        let save = action == "saveDirectory";
        let (input, entry) = tokio::task::spawn_blocking(move || {
            let entry = if save {
                Some(Directory {
                    path: directory(&input.root)?,
                    trust_subdirectories: input.trust_subdirectories,
                    projects: BTreeSet::new(),
                })
            } else {
                None
            };
            Ok::<_, String>((input, entry))
        })
        .await
        .map_err(|_| "校验信任目录失败")??;
        let mut guard = self.projects.lock().await;
        let p = guard.as_mut().ok_or("请先刷新信任目录")?;
        self.commit(p, input, entry)
    }
    fn commit(
        &self,
        p: &mut Projects,
        input: Input,
        mut entry: Option<Directory>,
    ) -> Result<Value, String> {
        let mut trust = p.trust.clone();
        if trust.revision != input.revision {
            return Err("信任目录已变化，请刷新后重试".into());
        }
        if let Some(original) = input.original {
            let i = trust
                .directories
                .iter()
                .position(|d| d.path == original)
                .ok_or("原目录不存在，请刷新")?;
            if let Some(next) = entry.as_mut().filter(|d| d.path == original) {
                if next.trust_subdirectories == trust.directories[i].trust_subdirectories {
                    return Ok(trust.view(self.desktop));
                }
                next.projects = std::mem::take(&mut trust.directories[i].projects);
            }
            trust.directories.remove(i);
        } else if entry.is_none() {
            return Err("请选择要删除的目录".into());
        }
        if let Some(entry) = entry {
            if trust.directories.iter().any(|d| d.path == entry.path) {
                return Err("目录已获授权，请编辑原有目录".into());
            }
            trust.directories.push(entry);
            trust.directories.sort_by(|a, b| a.path.cmp(&b.path));
        }
        let roots = trust.reconcile();
        if p.entries
            .values()
            .any(|e| !roots.contains(&e.snapshot.root) && e.active())
        {
            return Err("该目录下仍有项目正在运行或编译，请先停止再撤销授权".into());
        }
        trust.revision = uuid::Uuid::new_v4().to_string();
        vault::save_trust(&self.trust_file(), &self.key, &trust)?;
        p.scans.clear();
        p.disk.retain(|root, _| roots.contains(root));
        p.warnings.retain(|root, _| roots.contains(root));
        p.roots = roots;
        p.trust = trust;
        Ok(p.trust.view(self.desktop))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::Key;
    use tokio::sync::Mutex;
    fn project(path: &Path) {
        fs::create_dir_all(path).unwrap();
        fs::write(path.join("pom.xml"), "<project/>").unwrap();
    }
    fn fixture(root: &Path) -> Manager {
        Manager {
            desktop: true,
            key: Key::new([3; 32]),
            file: root.join("projects.enc"),
            projects: Mutex::new(None),
        }
    }
    async fn settings(m: &Manager) -> Value {
        m.execute("directories", Input::default()).await.unwrap()
    }
    fn edit(state: &Value, path: &Path) -> Input {
        Input {
            root: path.into(),
            revision: state["revision"].as_str().unwrap().into(),
            ..Default::default()
        }
    }
    #[test]
    fn browse_returns_one_level_only() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let nested = root.join("代码");
        project(&nested.join("service"));
        project(&root.join(".hidden"));
        project(&root.join("App"));
        #[cfg(unix)]
        std::os::unix::fs::symlink(&nested, root.join("link")).unwrap();
        assert_eq!(
            browse(root.into()).unwrap(),
            json!([
                {"name":"App","path":root.join("App")},
                {"name":"代码","path":nested}
            ])
        );
        assert_eq!(browse(nested).unwrap()[0]["name"], "service");
        assert_eq!(browse(root.join("App")).unwrap(), json!([]));
        assert!(browse(root.join("App/pom.xml")).is_err());
        assert!(browse("relative".into()).is_err());
        assert!(browse(root.join("..")).is_err());
    }

    #[tokio::test]
    async fn add_edit_remove_reopen_and_reject_stale_updates() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let (a, b) = (root.join("a"), root.join("b"));
        project(&a);
        project(&b);
        let m = fixture(&root);
        let empty = settings(&m).await;
        let first = m.execute("saveDirectory", edit(&empty, &a)).await.unwrap();
        assert!(m.execute("saveDirectory", edit(&empty, &b)).await.is_err());
        assert!(m.execute("saveDirectory", edit(&first, &a)).await.is_err());
        let mut switch = edit(&first, &b);
        switch.original = Some(a.clone());
        let second = m.execute("saveDirectory", switch).await.unwrap();
        assert_eq!(second["directories"][0]["path"], json!(b));
        let reopened = fixture(&root);
        assert_eq!(settings(&reopened).await, second);
        assert!(reopened
            .execute("preview", edit(&second, &a))
            .await
            .is_err());
        let remove = Input {
            original: Some(b),
            ..edit(&second, &a)
        };
        reopened.execute("deleteDirectory", remove).await.unwrap();
        assert_eq!(settings(&fixture(&root)).await["directories"], json!([]));
    }
    #[tokio::test]
    async fn scan_and_select_projects_per_account() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let base = root.join("collection");
        let a = base.join("one");
        let b = (0..16)
            .fold(base.clone(), |dir, _| dir.join("group"))
            .join("two");
        let outside = root.join("outside");
        for path in [
            &a,
            &b,
            &outside,
            &a.join("module"),
            &base.join("target/ignored"),
        ] {
            project(path)
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, base.join("linked")).unwrap();
        let m = fixture(&root);
        let saved = m
            .execute(
                "saveDirectory",
                Input {
                    trust_subdirectories: true,
                    ..edit(&settings(&m).await, &base)
                },
            )
            .await
            .unwrap();
        assert_eq!(
            saved["directories"],
            json!([{"path":base,"trustSubdirectories":true}])
        );
        let mut p = m.load().unwrap();
        assert!(p.roots.is_empty());
        let mut scan = m
            .sidebar_action(&mut p, "guest", "startScan", Input::default())
            .unwrap();
        let id = scan["id"].as_str().unwrap().to_string();
        let request = || Input {
            id: id.clone(),
            ..Default::default()
        };
        assert!(m
            .sidebar_action(&mut p, "other", "stopScan", request())
            .is_err());
        while scan["running"] == true {
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            scan = m
                .sidebar_action(&mut p, "guest", "scanStatus", request())
                .unwrap();
        }
        let stopped = m
            .sidebar_action(&mut p, "guest", "stopScan", request())
            .unwrap();
        assert_eq!(
            stopped["projects"],
            json!(BTreeSet::from([a.clone(), b.clone()]))
        );
        let select = |path: &Path| Input {
            projects: BTreeSet::from([path.into()]),
            ..request()
        };
        assert!(m
            .sidebar_action(&mut p, "guest", "addProjects", select(&outside))
            .is_err());
        assert!(p.roots.is_empty());
        #[cfg(unix)]
        {
            fs::rename(&a, base.join("moved")).unwrap();
            std::os::unix::fs::symlink(&outside, &a).unwrap();
            assert!(m
                .sidebar_action(&mut p, "guest", "addProjects", select(&a))
                .is_err());
        }
        m.sidebar_action(&mut p, "guest", "addProjects", select(&b))
            .unwrap();
        let mut reopened = m.load().unwrap();
        assert!(reopened.trust.visible("guest", &b));
        assert!(!reopened.trust.visible("root", &b));
        assert!(!b.join(".super-toolbox").exists());
        m.sidebar_action(&mut reopened, "guest", "removeProject", edit(&saved, &b))
            .unwrap();
        let removed = m.load().unwrap();
        assert!(!removed.trust.visible("guest", &b));
        assert!(removed.checked_root(&b).is_ok());
        m.commit(
            &mut p,
            Input {
                original: Some(base),
                ..edit(&saved, &b)
            },
            None,
        )
        .unwrap();
        assert!(p.roots.is_empty());
        assert!(m
            .sidebar_action(&mut p, "guest", "addProjects", select(&b))
            .is_err());
    }

    #[tokio::test]
    async fn changing_scope_revokes_descendants_and_expires_scans() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let base = root.join("collection");
        let child = base.join("child");
        project(&child);
        let m = fixture(&root);
        let mut input = edit(&settings(&m).await, &base);
        input.trust_subdirectories = true;
        let saved = m.execute("saveDirectory", input).await.unwrap();
        let mut p = m.load().unwrap();
        p.trust.set_visible("guest", child.clone(), true);
        p.roots = p.trust.roots();
        m.sidebar_action(&mut p, "guest", "startScan", Input::default())
            .unwrap();
        let mut change = edit(&saved, &base);
        change.original = Some(base.clone());
        m.commit(
            &mut p,
            change,
            Some(Directory {
                path: base.clone(),
                trust_subdirectories: false,
                projects: Default::default(),
            }),
        )
        .unwrap();
        assert!(p.scans.is_empty());
        assert!(!p.trust.visible("guest", &child));
        assert!(p.checked_root(&child).is_err());
        let reopened = m.load().unwrap();
        assert_eq!(reopened.trust.paths(), vec![(base, false)]);
        assert!(reopened.roots.is_empty());
        assert!(pom(&child));
    }

    #[test]
    fn old_directories_keep_only_exact_projects() {
        let base = PathBuf::from("collection");
        let child = base.join("project");
        let separate = base.join("explicit");
        let mut trust: Trust = serde_json::from_value(json!({
            "revision":"old",
            "directories":[{"path":base,"recursive":true,"projects":[child]}, {"path":separate,"projects":[separate]}],
            "known":[child,separate],"sidebars":{"guest":[child,separate]}
        })).unwrap();
        assert_eq!(trust.reconcile(), BTreeSet::from([separate.clone()]));
        assert_eq!(
            trust.paths(),
            vec![(base, false), (separate.clone(), false)]
        );
        assert!(!trust.visible("guest", &child));
        assert!(!trust.visible("root", &child));
        assert!(trust.visible("guest", &separate));
        assert!(trust.visible("root", &separate));
    }
}
