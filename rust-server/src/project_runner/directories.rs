use super::{vault, Input, Manager, Projects};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Directory {
    path: PathBuf,
    recursive: bool,
    projects: BTreeSet<PathBuf>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Trust {
    pub(super) revision: String,
    directories: Vec<Directory>,
}
impl Default for Trust {
    fn default() -> Self {
        Self {
            revision: uuid::Uuid::new_v4().to_string(),
            directories: vec![],
        }
    }
}
impl Trust {
    pub(super) fn initial(roots: &BTreeSet<PathBuf>) -> Self {
        let directories = roots
            .iter()
            .map(|path| Directory {
                path: path.clone(),
                recursive: false,
                projects: BTreeSet::from([path.clone()]),
            })
            .collect();
        Self {
            directories,
            ..Default::default()
        }
    }
    pub(super) fn roots(&self) -> BTreeSet<PathBuf> {
        self.directories
            .iter()
            .flat_map(|d| d.projects.iter().cloned())
            .collect()
    }
    pub(super) fn view(&self, desktop: bool) -> Value {
        json!({"desktop":desktop,"revision":self.revision,"directories":self.directories})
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
fn pom(root: &Path) -> bool {
    root.join("pom.xml")
        .symlink_metadata()
        .is_ok_and(|m| m.is_file())
}

// Discover names only. Never enter symlinks, read IDEA values or grant new
// projects as a side effect of refreshing a collection.
fn discover(root: PathBuf) -> Result<BTreeSet<PathBuf>, String> {
    let mut pending = vec![(root, 0)];
    let mut found = BTreeSet::new();
    let mut visited = 0;
    while let Some((dir, depth)) = pending.pop() {
        if pom(&dir) {
            found.insert(dir);
            if found.len() > 512 {
                return Err("发现的项目过多，请选择更小的目录".into());
            }
            // A Maven reactor owns its modules.
            continue;
        }
        if depth >= 12 {
            continue;
        }
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(_) if depth > 0 => continue,
            Err(_) => return Err("无法读取项目集合目录".into()),
        };
        for e in entries.flatten() {
            visited += 1;
            if visited > 100000 {
                return Err("目录过大，请缩小扫描范围".into());
            }
            let name = e.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.starts_with('.')
                || matches!(
                    name,
                    "target" | "node_modules" | "dist" | "build" | "vendor" | "out"
                )
            {
                continue;
            }
            if e.file_type().is_ok_and(|t| t.is_dir())
                && e.path().canonicalize().ok().as_ref() == Some(&e.path())
            {
                pending.push((e.path(), depth + 1));
            }
        }
    }
    Ok(found)
}

fn validate(input: &Input) -> Result<Directory, String> {
    let path = directory(&input.root)?;
    let projects = if input.recursive {
        if input.projects.is_empty() {
            return Err("请至少选择一个要信任的 Maven 项目".into());
        }
        let found = discover(path.clone())?;
        if !input.projects.is_subset(&found) {
            return Err("所选项目不属于该集合或已变化，请重新扫描".into());
        }
        input.projects.clone()
    } else {
        if !pom(&path) {
            return Err("该目录没有 pom.xml，请选择 Maven 项目根目录或改用项目集合".into());
        }
        BTreeSet::from([path.clone()])
    };
    Ok(Directory {
        path,
        recursive: input.recursive,
        projects,
    })
}

impl Manager {
    pub(super) fn trust_file(&self) -> PathBuf {
        self.file.with_file_name("java-trust.v1.enc")
    }
    pub(super) async fn scan(root: PathBuf) -> Result<Value, String> {
        tokio::task::spawn_blocking(move || Ok(json!(discover(directory(&root)?)?)))
            .await
            .map_err(|_| "扫描项目目录失败")?
    }
    pub(super) async fn change(&self, action: &str, input: Input) -> Result<Value, String> {
        let save = action == "saveDirectory";
        let (input, entry) = tokio::task::spawn_blocking(move || {
            let entry = if save { Some(validate(&input)?) } else { None };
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
        entry: Option<Directory>,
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
            trust.directories.remove(i);
        } else if entry.is_none() {
            return Err("请选择要删除的目录".into());
        }
        if let Some(entry) = entry {
            if trust
                .directories
                .iter()
                .any(|d| d.path == entry.path || !d.projects.is_disjoint(&entry.projects))
            {
                return Err("目录或所选项目已获授权，请编辑原有目录".into());
            }
            trust.directories.push(entry);
            trust.directories.sort_by(|a, b| a.path.cmp(&b.path));
        }
        let roots = trust.roots();
        if p.entries
            .values()
            .any(|e| !roots.contains(&e.snapshot.root) && e.active())
        {
            return Err("该目录下仍有项目正在运行或编译，请先停止再撤销授权".into());
        }
        trust.revision = uuid::Uuid::new_v4().to_string();
        vault::save_trust(&self.trust_file(), &self.key, &trust)?;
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
    async fn collection_requires_explicit_choices_and_never_follows_links() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let base = root.join("collection");
        let a = base.join("one");
        let b = base.join("group/two");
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
        assert_eq!(
            discover(base.clone()).unwrap(),
            BTreeSet::from([a.clone(), b.clone()])
        );
        let m = fixture(&root);
        let s = settings(&m).await;
        let mut input = edit(&s, &base);
        input.recursive = true;
        assert!(validate(&input).is_err());
        input.projects.insert(outside);
        assert!(validate(&input).is_err());
        input.projects = BTreeSet::from([a.clone()]);
        m.execute("saveDirectory", input).await.unwrap();
        project(&base.join("later"));
        let listed = m.execute("list", Input::default()).await.unwrap();
        assert_eq!(listed["roots"], json!([a]));
        assert!(m.execute("preview", edit(&s, &b)).await.is_err());
    }
}
