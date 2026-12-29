// A reactor shares its target directories across launch configurations.
// Remember only the last successful build for the whole root. Never persist
// configuration values, arguments or the actual classpath in this marker.
use super::{Key, Snapshot};
use ring::digest::{digest, SHA256};
use ring::hmac;
use std::{
    env, fs,
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Goal {
    Cached,
    Compile,
    Clean,
    Recompile,
    Package,
    PackageTest,
}
impl Goal {
    pub(super) fn select(action: &str, cached: bool) -> Self {
        match action {
            "clean" => Self::Clean,
            "recompile" => Self::Recompile,
            "package" => Self::Package,
            "packageTest" => Self::PackageTest,
            "compile" => Self::Compile,
            _ if cached => Self::Cached,
            _ => Self::Compile,
        }
    }
    pub(super) fn name(self) -> Option<&'static str> {
        Some(match self {
            Self::Cached => return None,
            Self::Compile => "compile",
            Self::Clean => "clean",
            Self::Recompile => "recompile",
            Self::Package => "package",
            Self::PackageTest => "packageTest",
        })
    }
    pub(super) fn package(self) -> bool {
        matches!(self, Self::Package | Self::PackageTest)
    }
    pub(super) fn cleans(self) -> bool {
        matches!(self, Self::Clean | Self::Recompile)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Marker {
    inputs: [u8; 32],
    classpath: [u8; 32],
    // Positions in the fingerprinted classpath, never raw dependency paths.
    absent_outputs: Vec<usize>,
}

#[derive(Clone)]
pub(super) struct Cache {
    pub(super) jdk: PathBuf,
    pub(super) maven: Option<PathBuf>,
    file: PathBuf,
    git: Option<super::git_environment::Program>,
    revision: Result<Option<[u8; 32]>, &'static str>,
    pub(super) inputs: [u8; 32],
}

fn hash(data: &[u8]) -> [u8; 32] {
    digest(&SHA256, data).as_ref().try_into().unwrap()
}

// Git resolves packed refs, detached HEAD and linked worktrees. A Maven
// reactor can be nested several directories below the checkout root.
fn revision_with(
    root: &Path,
    program: Option<&super::git_environment::Program>,
) -> Result<Option<[u8; 32]>, &'static str> {
    let error = "无法确认 Git 分支或提交";
    for dir in root.ancestors() {
        if !dir.join(".git").try_exists().map_err(|_| error)? {
            continue;
        }
        let _read = super::git_environment::GATE.try_read().map_err(|_| error)?;
        let mut git = program.ok_or(error)?.command();
        let output = git
            .current_dir(dir)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_COMMON_DIR")
            .args(["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"])
            .output()
            .map_err(|_| error)?;
        if !output.status.success() || output.stdout.is_empty() {
            return Err(error);
        }
        return Ok(Some(hash(&output.stdout)));
    }
    Ok(None)
}

#[cfg(test)]
fn git_revision(root: &Path) -> Result<Option<[u8; 32]>, &'static str> {
    revision_with(root, Some(&super::git_environment::Program::test_system()))
}

impl Cache {
    #[cfg(test)]
    pub(super) fn new(
        file: &Path,
        s: &Snapshot,
        key: &Key,
        jdk: PathBuf,
        maven: Option<PathBuf>,
    ) -> Self {
        Self::with_git(
            file,
            s,
            key,
            jdk,
            maven,
            Some(super::git_environment::Program::test_system()),
        )
    }

    pub(super) fn with_git(
        file: &Path,
        s: &Snapshot,
        key: &Key,
        jdk: PathBuf,
        maven: Option<PathBuf>,
        git: Option<super::git_environment::Program>,
    ) -> Self {
        let name: String = hash(s.root.as_os_str().as_encoded_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let c = &s.config;
        // Only fields consumed by the Maven invocation. The same module can
        // have many launch profiles. Do not store a guessable hash of secrets.
        let release = fs::read(jdk.join("release"))
            .or_else(|_| fs::read(jdk.join("version.txt")))
            .unwrap_or_default();
        let revision = revision_with(&s.root, git.as_ref());
        let mut data = Zeroizing::new(
            serde_json::to_vec(&(
                "java-build-v3",
                maven
                    .as_ref()
                    .map(|path| path.as_os_str().as_encoded_bytes()),
                &c.module,
                &c.jdk,
                jdk.as_os_str().as_encoded_bytes(),
                hash(&release),
                &c.settings,
                &c.profile,
                &c.build_env,
            ))
            .unwrap(),
        );
        if let Ok(Some(id)) = revision {
            data.extend_from_slice(&id);
        }
        let tag = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key.as_ref()), &data);
        Self {
            jdk,
            maven,
            git,
            revision,
            file: file.with_file_name(format!("java-build-{name}.cache")),
            inputs: tag.as_ref().try_into().unwrap(),
        }
    }
    pub(super) fn check_revision(&self, root: &Path) -> Result<(), &'static str> {
        // If Git was unavailable at the outset, only a fresh build is allowed.
        if let Ok(start) = self.revision {
            if start != revision_with(root, self.git.as_ref())? {
                return Err("启动期间 Git 分支或提交已变化，请重新运行");
            }
        }
        Ok(())
    }
    pub(super) fn clear(&self) -> Result<(), &'static str> {
        match fs::remove_file(&self.file) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("无法清除编译记录"),
        }
    }
    pub(super) fn save(&self, root: &Path, cp: &str) -> Result<usize, &'static str> {
        if self.revision? != revision_with(root, self.git.as_ref())? {
            return Err("编译期间 Git 分支或提交已变化");
        }
        let mut absent_outputs = Vec::new();
        for (i, path) in env::split_paths(cp).enumerate() {
            if !path.is_absolute() {
                return Err("依赖路径不是绝对路径");
            }
            if path.try_exists().map_err(|_| "无法检查依赖路径")? {
                continue;
            }
            // Maven includes an output path even for reactor modules that
            // produce no classes/resources. Only tolerate this at build time.
            if i > 0 && empty_output(root, &path) {
                absent_outputs.push(i);
            } else {
                return Err("编译后仍有依赖文件缺失");
            }
        }
        let count = absent_outputs.len();
        let marker = Marker {
            inputs: self.inputs,
            classpath: hash(cp.as_bytes()),
            absent_outputs,
        };
        let error = "无法写入编译缓存";
        let mut temp =
            tempfile::NamedTempFile::new_in(self.file.parent().unwrap()).map_err(|_| error)?;
        serde_json::to_writer(&mut temp, &marker).map_err(|_| error)?;
        temp.persist(&self.file).map_err(|_| error)?;
        Ok(count)
    }
    pub(super) fn lookup(&self, s: &Snapshot) -> Result<String, &'static str> {
        self.revision?;
        let data = fs::read(&self.file).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "没有成功编译记录"
            } else {
                "无法读取编译记录"
            }
        })?;
        if data.len() == 32 {
            return Err("旧版缓存需首次重新编译");
        }
        let marker: Marker = serde_json::from_slice(&data).map_err(|_| "缓存记录无效")?;
        if self.inputs != marker.inputs {
            return Err("编译配置、Git 分支或提交已变化");
        }
        let cp = classpath(s)?;
        if marker.classpath != hash(cp.as_bytes()) {
            return Err("运行类路径已变化");
        }
        for (i, path) in env::split_paths(&cp).enumerate() {
            if !path.is_absolute() {
                return Err("依赖路径不是绝对路径");
            }
            if marker.absent_outputs.binary_search(&i).is_ok() {
                if i == 0 || !empty_output(&s.root, &path) {
                    return Err("无输出模块已移除或路径无效");
                }
                if path.try_exists().map_err(|_| "无法检查依赖路径")? {
                    return Err("模块输出状态已变化");
                }
            } else if path.ends_with("target/classes") {
                if !path.is_dir() {
                    return Err("原有模块输出目录已缺失");
                }
            } else if path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("jar"))
            {
                if !path.is_file() {
                    return Err("依赖 JAR 已缺失");
                }
            } else if !path.exists() {
                return Err("依赖路径已缺失");
            }
        }
        Ok(cp)
    }
}

fn empty_output(root: &Path, path: &Path) -> bool {
    if !path.ends_with("target/classes") {
        return false;
    }
    let Some(module) = path.parent().and_then(Path::parent) else {
        return false;
    };
    let Ok(real) = module.canonicalize() else {
        return false;
    };
    real.starts_with(root) && matches_module_path(module, &real) && real.join("pom.xml").is_file()
}

fn matches_module_path(module: &Path, real: &Path) -> bool {
    if module == real {
        return true;
    }
    // Maven writes ordinary Windows paths while canonicalize returns verbatim
    // paths. Allow only that prefix difference, never a redirected module.
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let mut given = module.components();
        let mut resolved = real.components();
        if let (Some(Component::Prefix(a)), Some(Component::Prefix(b))) =
            (given.next(), resolved.next())
        {
            let same_volume = match (a.kind(), b.kind()) {
                (Prefix::Disk(x), Prefix::VerbatimDisk(y)) => x == y,
                (Prefix::UNC(x, s), Prefix::VerbatimUNC(y, t)) => x == y && s == t,
                _ => false,
            };
            return same_volume && given.eq(resolved);
        }
    }
    false
}

pub(super) fn classpath(s: &Snapshot) -> Result<String, &'static str> {
    let target = s.root.join(&s.config.module).join("target");
    let classes = target.join("classes");
    if !classes
        .join(s.config.main_class.replace('.', "/") + ".class")
        .is_file()
    {
        return Err("未找到启动类，请核对模块与启动类");
    }
    let file = target.join("super-toolbox-classpath.txt");
    if !file
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= 8 * 1024 * 1024)
    {
        return Err("运行时类路径文件无效");
    }
    let cp = fs::read_to_string(file).map_err(|_| "未找到 Maven 生成的运行时类路径")?;
    let paths = std::iter::once(classes)
        .chain(env::split_paths(cp.trim()).filter(|p| !p.as_os_str().is_empty()));
    env::join_paths(paths)
        .map_err(|_| "无法组装 Java 类路径")?
        .into_string()
        .map_err(|_| "类路径编码无效")
}

pub(super) fn artifacts(target: &Path) -> Vec<PathBuf> {
    if target.canonicalize().ok().as_deref() != Some(target) {
        return vec![];
    }
    let mut results: Vec<_> = fs::read_dir(target)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_file()))
        .map(|entry| entry.path())
        .filter(|path| {
            matches!(
                path.extension().and_then(|s| s.to_str()),
                Some("jar" | "war" | "ear")
            )
        })
        .take(64)
        .collect();
    results.sort();
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_launch_actions_reuse_cache() {
        for action in ["start", "startDebug", "restart"] {
            assert!(Goal::select(action, true) == Goal::Cached);
            assert!(Goal::select(action, false) == Goal::Compile);
        }
        for action in ["clean", "compile", "recompile", "package", "packageTest"] {
            assert_eq!(Goal::select(action, true).name(), Some(action));
        }
    }

    #[test]
    fn nested_reactor_tracks_branch_and_commit_even_with_unchanged_sources() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("java/service");
        fs::create_dir_all(&root).unwrap();
        assert_eq!(git_revision(&root), Ok(None));
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .current_dir(temp.path())
                .args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "-c",
                    "commit.gpgsign=false",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init"]);
        assert!(git_revision(&root).is_err());
        git(&["commit", "--allow-empty", "-m", "first"]);
        let first = git_revision(&root).unwrap().unwrap();
        git(&["checkout", "-b", "test/same-commit"]);
        let second = git_revision(&root).unwrap().unwrap();
        assert_ne!(first, second);
        git(&["commit", "--allow-empty", "-m", "second"]);
        let third = git_revision(&root).unwrap().unwrap();
        assert_ne!(second, third);
        git(&["checkout", "--detach"]);
        assert_ne!(third, git_revision(&root).unwrap().unwrap());
    }

    #[test]
    fn empty_outputs_require_a_real_module_inside_the_reactor() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let root = base.join("reactor");
        let outside = base.join("reactor-other");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("pom.xml"), "<project/>").unwrap();
        assert!(!empty_output(&root, &outside.join("target/classes")));
        assert!(!empty_output(&root, &root.join("target/classes")));
        fs::write(root.join("pom.xml"), "<project/>").unwrap();
        assert!(empty_output(&root, &root.join("target/classes")));
        assert!(!empty_output(&root, &root.join("target/missing.jar")));
    }

    #[cfg(windows)]
    #[test]
    fn maven_module_paths_allow_only_the_verbatim_prefix_difference() {
        let real = Path::new(r"\\?\D:\repo\module");
        assert!(matches_module_path(Path::new("D:/repo/module"), real));
        assert!(!matches_module_path(Path::new("C:/repo/module"), real));
        assert!(!matches_module_path(Path::new("D:/repo/alias"), real));
        assert!(!matches_module_path(
            Path::new("D:/repo/../repo/module"),
            real
        ));
        assert!(matches_module_path(
            Path::new(r"\\server\share\repo"),
            Path::new(r"\\?\UNC\server\share\repo"),
        ));
    }

    #[test]
    fn cache_tracks_build_inputs_and_reactor_outputs_not_runtime_settings() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let project: Snapshot = serde_json::from_value(json!({
            "root":root,"id":"demo","revision":"v1","config":{
                "name":"demo","module":".","main_class":"demo.Main","jdk":"17","settings":"",
                "profile":"","work_dir":root,"build_env":{},"run_env":{},"missing":[],"vm_options":[],"args":[]
            }
        })).unwrap();
        let file = root.join("server.enc");
        let target = root.join("target");
        let main = target.join("classes/demo/Main.class");
        fs::create_dir_all(main.parent().unwrap()).unwrap();
        fs::write(&main, b"").unwrap();
        let jar = target.join("demo.jar");
        fs::write(&jar, b"").unwrap();
        fs::write(target.join("demo.jar.original"), b"").unwrap();
        assert_eq!(artifacts(&target), vec![jar.clone()]);
        let cpfile = target.join("super-toolbox-classpath.txt");
        let key = Key::new([42; 32]);
        let jdk = root.join("jdk");
        fs::create_dir(&jdk).unwrap();
        fs::write(jdk.join("release"), "17").unwrap();
        let make = |s: &Snapshot| Cache::new(&file, s, &key, jdk.clone(), None);
        let empty = root.join("empty");
        let sibling = root.join("sibling/target/classes");
        fs::create_dir_all(&empty).unwrap();
        fs::write(empty.join("pom.xml"), "<project/>").unwrap();
        fs::create_dir_all(&sibling).unwrap();
        fs::write(root.join("sibling/pom.xml"), "<project/>").unwrap();
        let output = empty.join("target/classes");
        // Exercise save and lookup with the path spelling emitted by Maven.
        #[cfg(windows)]
        let output = {
            let path = output.to_str().unwrap();
            match path.strip_prefix(r"\\?\UNC\") {
                Some(share) => PathBuf::from(format!(r"\\{share}")),
                None => PathBuf::from(path.trim_start_matches(r"\\?\")),
            }
        };
        let paths = env::join_paths([jar.clone(), output, sibling.clone()]).unwrap();
        let paths = paths.to_str().unwrap();
        fs::write(&cpfile, paths).unwrap();
        let cache = make(&project);
        assert!(cache.lookup(&project).is_err());
        fs::write(&cache.file, [0; 32]).unwrap();
        assert!(cache.lookup(&project).unwrap_err().contains("旧版"));
        let cp = classpath(&project).unwrap();
        assert_eq!(cache.save(&root, &cp).unwrap(), 1);
        let mut other = project.clone();
        other.revision = "v2".into();
        other.id = "copy".into();
        other.port = Some(8091);
        other.config.run_env.insert("DEMO".into(), "test".into());
        other.config.vm_options.push("-Xmx1g".into());
        other.config.args.push("--test".into());
        other.config.spring_profile = "dev".into();
        other.config.name = "copy".into();
        assert_eq!(make(&other).lookup(&other).unwrap(), cp);
        for field in ["jdk", "profile", "settings", "module"] {
            let mut changed = other.clone();
            match field {
                "jdk" => changed.config.jdk = "21".into(),
                "profile" => changed.config.profile = "different".into(),
                "settings" => changed.config.settings = "other.xml".into(),
                _ => changed.config.module = "other".into(),
            }
            assert!(make(&changed)
                .lookup(&changed)
                .unwrap_err()
                .contains("编译配置"));
        }
        other
            .config
            .build_env
            .insert("PASSWORD".into(), "fake-build-secret".into());
        assert!(make(&other).lookup(&other).is_err());
        fs::write(jdk.join("release"), "21").unwrap();
        assert!(make(&project).lookup(&project).is_err());
        fs::write(&cpfile, "").unwrap();
        assert!(cache.lookup(&project).is_err());
        fs::write(&cpfile, paths).unwrap();
        fs::remove_file(&jar).unwrap();
        assert!(cache.lookup(&project).unwrap_err().contains("JAR"));
        assert!(cache.save(&root, &cp).is_err());
        fs::write(&jar, b"").unwrap();
        fs::remove_file(&main).unwrap();
        assert!(cache.lookup(&project).is_err());
        fs::write(&main, b"").unwrap();
        fs::remove_dir(&sibling).unwrap();
        assert!(cache.lookup(&project).unwrap_err().contains("原有模块"));
        fs::create_dir(&sibling).unwrap();
        assert!(cache.lookup(&project).is_ok());
        fs::remove_file(empty.join("pom.xml")).unwrap();
        assert!(cache.lookup(&project).is_err());
        cache.clear().unwrap();
        assert!(!cache.file.exists());
    }
}
