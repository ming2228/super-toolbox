use super::{
    scan::{self, Tool},
    *,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Write,
    path::Component,
};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
pub(super) struct Record {
    id: String,
    kind: Kind,
    home: PathBuf,
    pub(super) directory: PathBuf,
    source: String,
    aliases: Vec<String>,
    ownership: Option<String>,
}

const MARKER: &str = ".super-toolbox-install-id";

impl Record {
    fn inspect(&self) -> Tool {
        let mut tool = scan::inspect(self.kind, &self.home);
        if tool.home != self.home || (self.ownership.is_some() && !self.owns()) {
            tool.issue = Some("安装目录已变化，请检查服务端文件".into());
        }
        tool
    }
    fn orphaned(&self) -> bool {
        self.ownership.is_some()
            && !matches!(self.directory.try_exists(), Ok(false))
            && !self.owns()
    }
    fn owns(&self) -> bool {
        let Some(marker) = &self.ownership else {
            return false;
        };
        let path = self.directory.join(MARKER);
        self.directory.is_absolute()
            && self.directory.parent().is_some()
            && self.home.starts_with(&self.directory)
            && self.directory.symlink_metadata().is_ok_and(|m| m.is_dir())
            && self.directory.canonicalize().is_ok()
            && scan::normalize(&self.directory) == self.directory
            && path
                .symlink_metadata()
                .is_ok_and(|m| m.is_file() && m.len() == marker.len() as u64)
            && fs::read_to_string(path).is_ok_and(|s| s == *marker)
    }
    fn view(&self, t: &Tool, default: bool) -> Value {
        json!({"id":self.id,"kind":self.kind,"directory":self.directory,"home":self.home,
            "source":self.source,"managed":self.ownership.is_some() && !self.orphaned(),
            "version":t.version,"major":t.major,"arch":t.arch,
            "vendor":t.vendor,"issue":t.issue,"isDefault":default})
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Registry {
    dirs: BTreeMap<Kind, PathBuf>,
    pub(super) roots: BTreeSet<PathBuf>,
    tools: Vec<Record>,
    excluded: BTreeSet<(Kind, PathBuf)>,
    defaults: BTreeMap<Kind, String>,
    profiles: BTreeMap<String, String>,
    #[serde(default)]
    maven_profiles: BTreeMap<String, String>,
}

pub(super) fn expand(raw: &str) -> Result<PathBuf, String> {
    let path = Path::new(raw.trim());
    let path = if let Ok(tail) = path.strip_prefix("~") {
        std::env::home_dir()
            .ok_or("无法读取服务端用户目录")?
            .join(tail)
    } else {
        path.to_owned()
    };
    if !scan::local(&path)
        || path.parent().is_none()
        || path.components().any(|p| p == Component::ParentDir)
        || path.to_string_lossy().chars().any(char::is_control)
    {
        return Err("请选择服务端本地绝对路径，不支持磁盘根目录或上级目录引用".into());
    }
    let mut existing = path.as_path();
    while !existing.try_exists().map_err(|_| "无法访问目录")? {
        existing = existing.parent().ok_or("路径无效")?;
    }
    if !existing.is_dir() {
        return Err("所选路径不是目录".into());
    }
    let mut real = scan::normalize(existing);
    if existing != path {
        real.push(path.strip_prefix(existing).unwrap());
    }
    if !scan::local(&real) || real.parent().is_none() {
        return Err("请选择本地目录".into());
    }
    Ok(real)
}

fn default_dir(kind: Kind) -> Result<PathBuf, String> {
    Ok(std::env::home_dir()
        .ok_or("无法读取服务端用户目录")?
        .join(match kind {
            Kind::Jdk => ".jdks",
            Kind::Maven => ".mavens",
        }))
}

impl Registry {
    pub(super) fn len(&self) -> usize {
        self.tools.len()
    }
    pub(super) fn dir(&self, kind: Kind) -> Result<PathBuf, String> {
        self.dirs
            .get(&kind)
            .cloned()
            .map(Ok)
            .unwrap_or_else(|| default_dir(kind))
    }
    pub(super) fn get(&self, id: &str) -> Result<&Record, String> {
        self.tools
            .iter()
            .find(|r| r.id == id)
            .ok_or_else(|| "环境记录已变化，请刷新后重试".into())
    }
    fn is_default(&self, r: &Record) -> bool {
        self.defaults.get(&r.kind) == Some(&r.id)
    }
    pub(super) fn view(&self) -> Result<Value, String> {
        let tools: Vec<_> = self
            .tools
            .iter()
            .map(|r| r.view(&r.inspect(), self.is_default(r)))
            .collect();
        Ok(
            json!({"jdkDir":self.dir(Kind::Jdk)?,"mavenDir":self.dir(Kind::Maven)?,
        "defaultJdkDir":default_dir(Kind::Jdk)?,"defaultMavenDir":default_dir(Kind::Maven)?,
        "roots":self.roots,"tools":tools,"os":std::env::consts::OS,"arch":std::env::consts::ARCH}),
        )
    }
    pub(super) fn register(
        &mut self,
        tool: Tool,
        source: &str,
        managed: Option<(PathBuf, String)>,
    ) -> bool {
        if !scan::local(&tool.home) || tool.home.parent().is_none() {
            return false;
        }
        let key = (tool.kind, tool.home.clone());
        if source == "自动" && self.excluded.contains(&key) {
            return false;
        }
        self.excluded.remove(&key);
        if let Some(old) = self
            .tools
            .iter_mut()
            .find(|r| r.kind == tool.kind && r.home == tool.home)
        {
            let mut changed = false;
            for alias in tool.aliases {
                if !old.aliases.contains(&alias) {
                    old.aliases.push(alias);
                    changed = true;
                }
            }
            if let Some((dir, token)) = managed {
                old.directory = dir;
                old.ownership = Some(token);
                old.source = "下载".into();
                changed = true;
            }
            return changed;
        }
        let (directory, ownership) = managed
            .map(|(p, m)| (p, Some(m)))
            .unwrap_or((tool.home.clone(), None));
        self.tools.push(Record {
            id: Uuid::new_v4().to_string(),
            kind: tool.kind,
            home: tool.home,
            directory,
            aliases: tool.aliases,
            ownership,
            source: if source == "自动" { "扫描" } else { source }.into(),
        });
        true
    }
    // Managed directory names include the exact release (including build) and a UUID.
    pub(super) fn has_release(&self, kind: Kind, release: &str) -> bool {
        self.tools.iter().any(|record| {
            record.kind == kind
                && record.ownership.is_some()
                && record
                    .directory
                    .file_name()
                    .and_then(|name| name.to_str())
                    .and_then(|name| name.rsplit_once('-'))
                    .is_some_and(|(name, _)| name == release)
        })
    }

    pub(super) fn install(
        &mut self,
        kind: Kind,
        prepared: &download::Prepared,
        store: &Store,
    ) -> Result<(), String> {
        let dir = &prepared.directory;
        let token = Uuid::new_v4().to_string();
        let mut tool = scan::inspect(kind, &prepared.root);
        if tool.issue.is_some() {
            return Err("下载的工具不完整，请重新下载".into());
        }
        let rel = tool
            .home
            .strip_prefix(&prepared.root)
            .map_err(|_| "安装包路径无效")?;
        tool.home = dir.join(rel);
        fs::File::create_new(prepared.root.join(MARKER))
            .and_then(|mut file| file.write_all(token.as_bytes()))
            .map_err(|_| "无法写入安装记录")?;
        if !self.register(tool, "下载", Some((dir.clone(), token))) {
            return Err("安装目录无效".into());
        }
        prepared.publish()?;
        let installed = self
            .tools
            .iter()
            .find(|r| r.directory == *dir && r.owns())
            .ok_or("安装目录已变化")?;
        if let Err(err) = store.save(self) {
            if installed.owns() {
                let _ = fs::remove_dir_all(dir);
            }
            return Err(err);
        }
        Ok(())
    }

    pub(super) fn quick(&self) -> Vec<Tool> {
        let mut found = scan::quick();
        for kind in [Kind::Jdk, Kind::Maven] {
            if let Ok(base) = self.dir(kind) {
                if base.is_dir() {
                    if let Ok(more) = scan::tree(&base, false, &mut |_| true) {
                        found.extend(more);
                    }
                }
            }
        }
        found
    }

    pub(super) fn merge_scan(&mut self, tools: Vec<Tool>, automatic: bool, full: bool) -> bool {
        let mut changed = false;
        if full {
            for r in self.tools.iter_mut().filter(|r| !r.aliases.is_empty()) {
                let aliases = tools
                    .iter()
                    .find(|t| t.kind == r.kind && t.home == r.home)
                    .map(|t| t.aliases.clone())
                    .unwrap_or_default();
                if r.aliases != aliases {
                    r.aliases = aliases;
                    changed = true;
                }
            }
        }
        for tool in tools {
            changed |= self.register(tool, if automatic { "自动" } else { "扫描" }, None);
        }
        changed
    }
    pub(super) fn discover(&mut self) -> bool {
        self.merge_scan(self.quick(), true, true)
    }

    fn forget(&mut self, id: &str) {
        self.defaults.retain(|_, v| v != id);
        self.profiles.retain(|_, v| v != id);
        self.maven_profiles.retain(|_, v| v != id);
        self.tools.retain(|r| r.id != id);
    }
    pub(super) fn deletion_target(&self, i: &Request) -> Result<Option<PathBuf>, String> {
        let r = self.get(&i.id)?;
        if r.ownership.is_none() || r.directory != i.directory {
            return Err("仅能删除由本服务下载并确认过的安装目录".into());
        }
        if !r.directory.try_exists().map_err(|_| "无法确认工具目录")? {
            return Ok(None);
        }
        if !r.owns() {
            return Err("安装目录或归属标记已变化，未删除任何文件".into());
        }
        if self
            .tools
            .iter()
            .any(|t| t.id != i.id && t.home.starts_with(&r.directory))
        {
            return Err("安装目录内存在其他工具，请先移除相关记录".into());
        }
        Ok(Some(r.directory.clone()))
    }

    fn change(&mut self, i: Request, checked: Option<usage::Checked>) -> Result<(), String> {
        let id = i.id.clone();
        match i.action.as_str() {
            "settings" => {
                for (kind, raw) in [(Kind::Jdk, i.jdk_dir), (Kind::Maven, i.maven_dir)] {
                    if raw.trim().is_empty() || Path::new(raw.trim()) == default_dir(kind)? {
                        self.dirs.remove(&kind);
                    } else {
                        let path = expand(&raw)?;
                        if self
                            .tools
                            .iter()
                            .any(|r| r.ownership.is_some() && path.starts_with(&r.directory))
                        {
                            return Err("保存目录不能位于已托管的安装目录内".into());
                        }
                        self.dirs.insert(kind, path);
                    }
                }
            }
            "forgetRoot" => {
                self.roots.remove(Path::new(&i.path));
            }
            "add" => {
                let path = expand(&i.path)?;
                let tool = scan::inspect(i.kind.ok_or("请选择工具类型")?, &path);
                if let Some(reason) = tool.issue {
                    return Err(format!("所选目录不可用：{reason}"));
                }
                if !self.register(tool, "手动", None) {
                    return Err("该工具已登记或路径不可用".into());
                }
            }
            "default" => {
                let r = self.get(&id)?;
                let kind = r.kind;
                if self.is_default(r) {
                    self.defaults.remove(&kind);
                } else {
                    if let Some(issue) = r.inspect().issue {
                        return Err(issue);
                    }
                    self.defaults.insert(kind, id);
                }
            }
            "remove" => {
                let r = self.get(&id)?;
                if r.ownership.is_some() && !r.orphaned() {
                    return Err("请使用托管工具删除操作".into());
                }
                self.excluded.insert((r.kind, r.home.clone()));
                self.forget(&id);
            }
            "delete" => {
                if let Some(dir) = self.deletion_target(&i)? {
                    checked
                        .ok_or("安装目录已变化，请重新检查占用")?
                        .verify(&dir)?;
                    fs::remove_dir_all(&dir)
                        .map_err(|_| "删除失败，请关闭使用该目录的程序并检查权限")?;
                }
                self.forget(&id);
            }
            _ => return Err("未知环境管理操作".into()),
        }
        Ok(())
    }
}

impl Store {
    pub(super) fn mutate(
        &self,
        input: Request,
        access: &Access,
        checked: Option<usage::Checked>,
    ) -> Result<Value, String> {
        let _guard = if input.action == "delete" {
            self.runtime.writes.try_lock().map_err(|_| usage::RETRY)?
        } else {
            self.runtime.writes.lock().map_err(|_| DENIED)?
        };
        if self.job().is_some_and(|j| j.running()) {
            return Err("请等待当前环境任务结束".into());
        }
        let mut reg = self.load()?;
        reg.change(input, checked)?;
        self.save(&reg)?;
        self.state(access)
    }
}

struct Selection {
    jdk: Result<usize, String>,
    maven: Option<usize>,
}

impl Registry {
    pub(super) fn bind(&mut self, s: &Snapshot, i: &Request) -> Result<(), String> {
        if i.scope != "profile" {
            return Err("仅支持为当前启动配置选择工具，请刷新页面".into());
        }
        let choices = match (&i.bindings, &i.expected, i.kind, i.tool_id.as_deref()) {
            (Some(b), Some(expected), None, None) => {
                // Binding changes do not increment the shared launch profile revision.
                if self
                    .profiles
                    .get(&s.id)
                    .map(String::as_str)
                    .unwrap_or_default()
                    != expected.jdk
                    || self
                        .maven_profiles
                        .get(&s.id)
                        .map(String::as_str)
                        .unwrap_or_default()
                        != expected.maven
                {
                    return Err("运行环境已在其他页面更改，请重新检测后确认".into());
                }
                vec![(Kind::Jdk, b.jdk.as_str()), (Kind::Maven, b.maven.as_str())]
            }
            (None, None, kind, Some(id)) => vec![(kind.unwrap_or(Kind::Jdk), id)],
            _ => return Err("请选择启动配置的运行环境".into()),
        };
        for &(kind, id) in &choices {
            if id.is_empty() {
                continue;
            }
            let r = self.get(id)?;
            let t = r.inspect();
            if r.kind != kind || t.issue.is_some() {
                return Err("请选择对应类型的可用工具".into());
            }
            if kind == Kind::Jdk && scan::major(&s.config.jdk).is_some_and(|v| t.major != Some(v)) {
                return Err("指定的 JDK 与当前配置要求的主版本不符".into());
            }
        }
        for (kind, id) in choices {
            let bindings = match kind {
                Kind::Jdk => &mut self.profiles,
                Kind::Maven => &mut self.maven_profiles,
            };
            if id.is_empty() {
                bindings.remove(&s.id);
            } else {
                bindings.insert(s.id.clone(), id.to_owned());
            }
        }
        Ok(())
    }

    fn inspect_tools(&self) -> Vec<(&Record, Tool)> {
        self.tools.iter().map(|r| (r, r.inspect())).collect()
    }

    fn select(
        &self,
        tools: &[(&Record, Tool)],
        s: Option<&Snapshot>,
        requested: &str,
    ) -> Selection {
        let request = requested.trim();
        let major = scan::major(request);
        let profile = s.and_then(|p| self.profiles.get(&p.id));
        let matches_sdk_name = |r: &Record| {
            !request.is_empty()
                && (r
                    .aliases
                    .iter()
                    .any(|name| name.eq_ignore_ascii_case(request))
                    || r.home
                        .file_name()
                        .is_some_and(|name| name.eq_ignore_ascii_case(request)))
        };
        let vendor = request
            .split(['-', ' ', '_'])
            .next()
            .unwrap_or_default()
            .to_lowercase();
        let jdk = tools
            .iter()
            .enumerate()
            .filter(|(_, (r, t))| {
                t.kind == Kind::Jdk
                    && t.issue.is_none()
                    && major.is_none_or(|v| t.major == Some(v))
                    && profile.is_none_or(|id| id == &r.id)
                    && (request.is_empty()
                        || major.is_some()
                        || matches_sdk_name(r)
                        || profile.is_some())
            })
            .min_by_key(|(_, (r, t))| {
                let matches = !vendor.is_empty()
                    && !vendor.starts_with(|c: char| c.is_ascii_digit())
                    && (t.vendor.to_lowercase().contains(&vendor)
                        || r.home.to_string_lossy().to_lowercase().contains(&vendor));
                (!matches_sdk_name(r), !self.is_default(r), !matches)
            })
            .map(|(idx, _)| idx)
            .ok_or_else(|| {
                if profile.is_some() {
                    "绑定的 JDK 已损坏或与版本不符，请重新选择".to_owned()
                } else if let Some(v) = major {
                    format!("未找到可用的 JDK {v}，请在项目运行中添加或下载")
                } else if request.is_empty() {
                    "未找到可用的 JDK，请在项目运行中添加或下载".to_owned()
                } else {
                    "未识别 IDEA 的 JDK 名称，请为当前启动配置选择 JDK".to_owned()
                }
            });
        let maven_profile = s.and_then(|p| self.maven_profiles.get(&p.id));
        let maven = tools
            .iter()
            .enumerate()
            .filter(|(_, (r, t))| {
                t.kind == Kind::Maven
                    && t.issue.is_none()
                    && maven_profile.is_none_or(|id| id == &r.id)
            })
            .min_by_key(|(_, (r, _))| !self.is_default(r))
            .map(|(idx, _)| idx);
        Selection { jdk, maven }
    }

    pub(super) fn check(&self, s: Option<&Snapshot>, requested: &str) -> Value {
        let inspected = self.inspect_tools();
        let selection = self.select(&inspected, s, requested);
        // Preview automatic matching from the same inventory without changing either binding.
        let automatic = self.select(&inspected, None, requested);
        let tool_id = |idx: usize| &inspected[idx].0.id;
        let tools: Vec<_> = inspected
            .iter()
            .map(|(r, t)| r.view(t, self.is_default(r)))
            .collect();
        json!({"tools":tools, "major":scan::major(requested),
          "jdk":selection.jdk.as_ref().ok().copied().map(tool_id),
          "issue":selection.jdk.as_ref().err(),
          "maven":selection.maven.map(tool_id),
          "automatic":{"jdk":automatic.jdk.as_ref().ok().copied().map(tool_id),
            "issue":automatic.jdk.as_ref().err(), "maven":automatic.maven.map(tool_id)},
          "mavenProfile":s.and_then(|p|self.maven_profiles.get(&p.id)),
          "profile":s.and_then(|p|self.profiles.get(&p.id))})
    }
    pub(super) fn resolve(&self, s: &Snapshot) -> Result<(PathBuf, Option<PathBuf>), String> {
        let tools = self.inspect_tools();
        let selection = self.select(&tools, Some(s), &s.config.jdk);
        let jdk = tools[selection.jdk?].1.home.clone();
        if selection.maven.is_none() && self.maven_profiles.contains_key(&s.id) {
            return Err("绑定的 Maven 已不可用，请重新选择或恢复自动匹配".into());
        }
        let mvn = selection
            .maven
            .map(|idx| scan::maven_program(&tools[idx].1.home));
        Ok((jdk, mvn))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_project_bindings_are_ignored_and_profile_choices_survive() {
        let mut data = serde_json::to_value(Registry::default()).unwrap();
        data.as_object_mut().unwrap().remove("maven_profiles");
        data["projects"] = json!({"demo":"old-jdk"});
        data["profiles"] = json!({"run":"selected-jdk"});
        let registry: Registry = serde_json::from_value(data).unwrap();
        assert_eq!(registry.profiles["run"], "selected-jdk");
        assert!(serde_json::to_value(registry)
            .unwrap()
            .get("projects")
            .is_none());
    }

    #[test]
    fn downloaded_releases_are_distinguished_by_kind_and_exact_build() {
        let temp = tempfile::tempdir().unwrap();
        let mut reg = Registry::default();
        let dir = scan::normalize(temp.path()).join("temurin-17.0.1+2-abc");
        let tool = scan::inspect(Kind::Jdk, &dir);
        reg.register(tool, "下载", Some((dir, "token".into())));
        assert!(reg.has_release(Kind::Jdk, "temurin-17.0.1+2"));
        assert!(!reg.has_release(Kind::Jdk, "temurin-17.0.1+20"));
        assert!(!reg.has_release(Kind::Maven, "temurin-17.0.1+2"));
        reg.forget(&reg.tools[0].id.clone());
        assert!(!reg.has_release(Kind::Jdk, "temurin-17.0.1+2"));
    }

    #[tokio::test]
    async fn deletion_requires_both_the_recorded_path_and_the_original_marker() {
        let temp = tempfile::tempdir().unwrap();
        let base = scan::normalize(temp.path());
        let dir = base.join("damaged-installation");
        fs::create_dir(&dir).unwrap();
        let marker = dir.join(MARKER);
        fs::write(&marker, "original").unwrap();
        let mut reg = Registry::default();
        let tool = scan::inspect(Kind::Jdk, &dir);
        assert!(reg.register(tool, "下载", Some((dir.clone(), "original".into()))));
        let id = reg.tools[0].id.clone();
        let delete = |path: &Path| Request {
            action: "delete".into(),
            id: id.clone(),
            directory: path.to_owned(),
            ..Default::default()
        };
        assert!(reg.deletion_target(&delete(&base)).is_err());
        assert!(reg.change(delete(&dir), None).is_err());
        fs::write(&marker, "replaced").unwrap();
        assert!(reg.deletion_target(&delete(&dir)).is_err());
        assert!(reg.tools[0].orphaned());
        assert!(dir.exists());
        fs::write(&marker, "original").unwrap();
        let checked = usage::check(dir.clone()).await.unwrap();
        reg.change(delete(&dir), Some(checked)).unwrap();
        assert!(reg.tools.is_empty());
        assert!(base.exists() && !dir.exists());
    }

    #[test]
    fn refreshes_idea_names_without_exposing_or_using_legacy_aliases() {
        let temp = tempfile::tempdir().unwrap();
        let mut tool = scan::inspect(Kind::Jdk, temp.path());
        tool.aliases.push("old".into());
        let mut reg = Registry::default();
        reg.merge_scan(vec![tool.clone()], true, true);
        let mut legacy = serde_json::to_value(&reg).unwrap();
        legacy["tools"][0]["alias"] = json!("manual");
        reg = serde_json::from_value(legacy).unwrap();
        let view = reg.view().unwrap();
        assert!(view["tools"][0].get("alias").is_none());
        assert!(view["tools"][0].get("aliases").is_none());
        tool.aliases = vec!["renamed".into()];
        assert!(reg.merge_scan(vec![tool], true, true));
        assert_eq!(reg.tools[0].aliases, ["renamed"]);
        assert!(reg.merge_scan(Vec::new(), true, true));
        assert!(reg.tools[0].aliases.is_empty());
        assert!(serde_json::to_value(&reg).unwrap()["tools"][0]
            .get("alias")
            .is_none());
    }
}
