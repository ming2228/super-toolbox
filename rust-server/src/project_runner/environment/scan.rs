//! Discovery is read-only. Never run a candidate or source its release metadata.
use super::Kind;
use regex::Regex;
use std::{
    collections::BTreeMap,
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    sync::LazyLock,
};

#[derive(Clone, Debug)]
pub(super) struct Tool {
    pub(super) kind: Kind,
    pub(super) home: PathBuf,
    pub(super) version: String,
    pub(super) major: Option<u32>,
    pub(super) vendor: String,
    pub(super) arch: String,
    pub(super) issue: Option<String>,
    pub(super) aliases: Vec<String>,
}

const JAVA: &str = if cfg!(windows) { "java.exe" } else { "java" };
const JAVAC: &str = if cfg!(windows) { "javac.exe" } else { "javac" };
const MVN: &str = if cfg!(windows) { "mvn.cmd" } else { "mvn" };

pub(super) fn normalize(path: &Path) -> PathBuf {
    let real = path.canonicalize().unwrap_or_else(|_| path.to_owned());
    // cmd.exe and the Maven batch launcher need a regular drive path.
    #[cfg(windows)]
    if let Some(local) = real.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        if local.as_bytes().get(1..3) == Some(b":\\") {
            return PathBuf::from(local);
        }
    }
    real
}

pub(super) fn local(path: &Path) -> bool {
    if !path.is_absolute() || path.to_str().is_none() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return false;
        };
        let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
            return false;
        };
        let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
        return matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 6);
    }
    #[cfg(not(windows))]
    true
}

fn named(path: &Path, name: &str) -> bool {
    path.file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s == name || (cfg!(windows) && s.eq_ignore_ascii_case(name)))
}

pub(super) fn maven_program(home: &Path) -> PathBuf {
    let program = home.join("bin").join(MVN);
    // A standalone launcher in a PATH entry need not have a Maven distribution.
    if !program.is_file() && home.join(MVN).is_file() {
        return home.join(MVN);
    }
    program
}

fn resolve_home(kind: Kind, path: &Path) -> PathBuf {
    let mut home = normalize(path);
    let launcher = match kind {
        Kind::Jdk => named(path, JAVA) || named(path, JAVAC),
        Kind::Maven => named(path, MVN),
    };
    if launcher && !home.is_dir() {
        if !named(&home, MVN) && !named(&home, JAVA) && !named(&home, JAVAC) {
            home = path.to_owned();
        }
        home.pop();
    }
    if named(&home, "bin") {
        home.pop();
    }
    // In JDK 8 a java symlink can point at the embedded JRE.
    if kind == Kind::Jdk
        && named(&home, "jre")
        && home
            .parent()
            .is_some_and(|p| p.join("bin").join(JAVAC).is_file())
    {
        home.pop();
    }
    for relative in nested_homes(kind) {
        let nested = home.join(relative);
        if real_subdir(&home, relative)
            && (kind == Kind::Jdk || nested.join("bin").join(MVN).is_file())
        {
            return normalize(&nested);
        }
    }
    home
}

fn nested_homes(kind: Kind) -> &'static [&'static str] {
    match kind {
        Kind::Jdk => &["Contents/Home", "libexec/openjdk.jdk/Contents/Home"],
        Kind::Maven => &["libexec"],
    }
}

// A nested bundle must not take a custom directory scan through a symlink.
// The root itself may be a known link (SDKMAN current, Homebrew opt, jenv).
fn real_subdir(base: &Path, subdir: &str) -> bool {
    let mut dir = base.to_owned();
    for part in Path::new(subdir).iter() {
        dir.push(part);
        let Ok(metadata) = dir.symlink_metadata() else {
            return false;
        };
        if !metadata.is_dir() {
            return false;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return false;
            }
        }
    }
    true
}

fn read_small(path: &Path, max: u64) -> Option<String> {
    let metadata = path.symlink_metadata().ok()?;
    if !metadata.is_file() || metadata.len() > max {
        return None;
    }
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(max + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() <= max as usize).then_some(text)
}

fn property<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    text.lines().find_map(|line| {
        let (name, value) = line.trim_start_matches('\u{feff}').split_once('=')?;
        let value = value.trim().trim_matches(['"', '\'']);
        (name.trim() == key && !value.is_empty() && value.len() <= 256).then_some(value)
    })
}

fn java_version(name: &str) -> Option<(&str, u32)> {
    if name.contains(['/', '\\', ':']) {
        return None;
    }
    // Require a token boundary or a known Java prefix. Don't interpret the
    // digits of x64, x86_64, aarch64, product years or build numbers as JDKs.
    static VERSION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(?:^|[\s_@("'-]|jdk|java|jbr|temurin|zulu|corretto|graalvm)(?P<version>(?:1\.)?(?P<major>[1-9][0-9]?)(?:[._][0-9]+)*(?:u[0-9]+)?(?:-ea)?(?:\+[0-9]+)?)(?:\b|_)"#).unwrap()
    });
    VERSION.captures_iter(name).find_map(|c| {
        let n: u32 = c.name("major")?.as_str().parse().ok()?;
        (4..=49)
            .contains(&n)
            .then_some((c.name("version")?.as_str(), n))
            .filter(|(_, n)| *n != 32)
    })
}

pub(super) fn major(name: &str) -> Option<u32> {
    java_version(name).map(|(_, n)| n)
}

fn maven_version(home: &Path) -> String {
    // Maven's own core JAR is more reliable than a versioned parent folder.
    if let Ok(lib) = fs::read_dir(home.join("lib")) {
        for entry in lib.take(512).flatten() {
            let name = entry.file_name();
            if let Some(version) = name
                .to_str()
                .and_then(|s| s.strip_prefix("maven-core-"))
                .and_then(|s| s.strip_suffix(".jar"))
                .filter(|s| s.starts_with(|c: char| c.is_ascii_digit()))
            {
                return version.to_owned();
            }
        }
    }
    let text = read_small(&home.join("version.txt"), 8192).unwrap_or_default();
    let folder = if named(home, "libexec") {
        home.parent().unwrap_or(home)
    } else {
        home
    };
    static VERSION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)^(?:(?:apache[- ]+)?maven[- ]+)?([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:-[a-z0-9.-]+)?)\b",
        )
        .unwrap()
    });
    [
        text.trim(),
        folder
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default(),
    ]
    .iter()
    .find_map(|name| VERSION.captures(name).map(|c| c[1].to_owned()))
    .unwrap_or_default()
}

pub(super) fn inspect(kind: Kind, path: &Path) -> Tool {
    let mut tool = Tool {
        kind,
        home: path.to_owned(),
        version: String::new(),
        major: None,
        vendor: String::new(),
        arch: String::new(),
        issue: None,
        aliases: Vec::new(),
    };
    if !local(path) {
        tool.issue = Some("请选择本机绝对路径".into());
        return tool;
    }
    tool.home = resolve_home(kind, path);
    let home = &tool.home;
    if !local(home) || home.parent().is_none() || !home.is_dir() {
        tool.issue = Some("安装目录不存在或不可访问".into());
        return tool;
    }
    let programs = match kind {
        Kind::Jdk => {
            let release = read_small(&home.join("release"), 128 * 1024).unwrap_or_default();
            let text = read_small(&home.join("version.txt"), 8192).unwrap_or_default();
            let field = |key| property(&release, key).or_else(|| property(&text, key));
            let version = field("JAVA_VERSION")
                .or_else(|| field("JAVA_RUNTIME_VERSION"))
                .or_else(|| field("VERSION"))
                .or_else(|| {
                    text.lines()
                        .find_map(|s| java_version(s.trim()).map(|(v, _)| v))
                });
            tool.version = version.unwrap_or_default().to_owned();
            tool.major = major(&tool.version);
            tool.vendor = field("IMPLEMENTOR")
                .or_else(|| field("JAVA_VENDOR"))
                .unwrap_or_default()
                .to_owned();
            tool.arch = field("OS_ARCH")
                .or_else(|| field("ARCH"))
                .unwrap_or_default()
                .to_owned();
            vec![home.join("bin").join(JAVA), home.join("bin").join(JAVAC)]
        }
        Kind::Maven => {
            tool.version = maven_version(home);
            tool.vendor = "Apache".into();
            vec![maven_program(home)]
        }
    };
    for program in programs {
        let name = program.file_name().unwrap_or_default().to_string_lossy();
        if !program.is_file() {
            tool.issue = Some(format!("缺少 {name}"));
            break;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if !program
                .metadata()
                .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
            {
                tool.issue = Some(format!("{name} 没有执行权限"));
                break;
            }
        }
    }
    tool
}

#[derive(Default)]
struct Found {
    positions: BTreeMap<(Kind, PathBuf), usize>,
    tools: Vec<Tool>,
}

impl Found {
    fn add(&mut self, kind: Kind, path: &Path, alias: Option<&str>) -> bool {
        if !local(path) || !path.exists() {
            return false;
        }
        let tool = inspect(kind, path);
        if tool.issue.is_some() {
            let bin = tool.home.join("bin");
            let partial = match kind {
                Kind::Jdk => bin.join(JAVA).is_file() || bin.join(JAVAC).is_file(),
                Kind::Maven => maven_program(&tool.home).is_file(),
            };
            if !partial {
                return false;
            }
        }
        let key = (tool.kind, tool.home.clone());
        let index = *self.positions.entry(key).or_insert_with(|| {
            self.tools.push(tool);
            self.tools.len() - 1
        });
        let aliases = &mut self.tools[index].aliases;
        if let Some(alias) = alias
            .map(str::trim)
            .filter(|a| !a.is_empty() && a.len() <= 256)
        {
            if !aliases.iter().any(|a| a == alias) {
                aliases.push(alias.to_owned());
            }
        }
        true
    }

    fn detect(&mut self, dir: &Path) -> bool {
        if !local(dir) || named(dir, "bin") {
            return false;
        }
        let mut found = false;
        for kind in [Kind::Jdk, Kind::Maven] {
            for subdir in nested_homes(kind).iter().copied().chain([""]) {
                let home = dir.join(subdir);
                if !real_subdir(dir, subdir) || !real_subdir(&home, "bin") {
                    continue;
                }
                let bin = home.join("bin");
                let present = match kind {
                    Kind::Jdk => bin.join(JAVAC).is_file() || bin.join(JAVA).is_file(),
                    Kind::Maven => bin.join(MVN).is_file(),
                };
                if present {
                    found |= self.add(kind, &home, None);
                    break;
                }
            }
        }
        found
    }

    fn installations(&mut self, base: &Path) {
        if local(base) && base.parent().is_some() {
            self.detect(base);
            for dir in children(base) {
                self.detect(&dir);
            }
        }
    }

    fn path_entry(&mut self, dir: &Path) {
        if !local(dir) || dir.parent().is_none() {
            return;
        }
        // Resolve alternatives and Homebrew links before taking the parent.
        // macOS /usr/bin/{java,javac} are system stubs even on a bare machine.
        if !(cfg!(target_os = "macos") && dir == Path::new("/usr/bin")) && !named(dir, "shims") {
            self.add(Kind::Jdk, &dir.join(JAVAC), None);
            self.add(Kind::Jdk, &dir.join(JAVA), None);
        }
        self.add(Kind::Maven, &dir.join(MVN), None);
    }

    fn idea_table(&mut self, file: &Path, user: &Path) {
        let Some(xml) = read_small(file, 4 * 1024 * 1024) else {
            return;
        };
        let options = roxmltree::ParsingOptions {
            nodes_limit: 80_000,
            ..Default::default()
        };
        let Ok(doc) = roxmltree::Document::parse_with_options(&xml, options) else {
            return;
        };
        for sdk in doc
            .descendants()
            .filter(|n| n.has_tag_name("jdk"))
            .take(256)
        {
            let value = |key: &str| {
                sdk.children()
                    .find(|n| n.has_tag_name(key))
                    .and_then(|n| n.attribute("value"))
            };
            if value("type").is_some_and(|t| t != "JavaSDK") {
                continue;
            }
            let Some(path) = value("homePath") else {
                continue;
            };
            let path = path.replace("$USER_HOME$", &user.to_string_lossy());
            self.add(Kind::Jdk, Path::new(&path), value("name"));
        }
    }

    fn idea(&mut self, user: &Path) {
        let mut configs = vec![
            user.join("Library/Application Support/JetBrains"),
            user.join(".config/JetBrains"),
        ];
        for key in ["APPDATA", "XDG_CONFIG_HOME"] {
            if let Some(dir) = env_dir(key) {
                configs.push(dir.join("JetBrains"));
            }
        }
        for config in configs {
            for product in children(&config) {
                let Some(name) = product.file_name().and_then(|s| s.to_str()) else {
                    continue;
                };
                if name.starts_with("IntelliJIdea")
                    || name.starts_with("IdeaIC")
                    || name.starts_with("IdeaIU")
                {
                    self.idea_table(&product.join("options/jdk.table.xml"), user);
                }
            }
        }
    }
}

fn children(dir: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.take(512).flatten() {
            if entry
                .file_type()
                .is_ok_and(|t| t.is_dir() || t.is_symlink())
            {
                dirs.push(entry.path());
            }
        }
    }
    dirs.sort();
    dirs
}

fn env_dir(key: &str) -> Option<PathBuf> {
    let path = PathBuf::from(env::var_os(key)?);
    (local(&path) && path.parent().is_some()).then_some(path)
}

pub(super) fn quick() -> Vec<Tool> {
    let mut found = Found::default();
    for (key, kind) in [
        ("JAVA_HOME", Kind::Jdk),
        ("JDK_HOME", Kind::Jdk),
        ("MAVEN_HOME", Kind::Maven),
        ("M2_HOME", Kind::Maven),
    ] {
        if let Some(home) = env_dir(key) {
            found.add(kind, &home, None);
        }
    }
    for dir in env::split_paths(&env::var_os("PATH").unwrap_or_default()).take(512) {
        found.path_entry(&dir);
    }
    if let Some(user) = env::home_dir().filter(|p| local(p) && p.parent().is_some()) {
        for base in [".jdks", ".mavens", "Library/Java/JavaVirtualMachines"] {
            found.installations(&user.join(base));
        }
        let sdkman = env_dir("SDKMAN_CANDIDATES_DIR").unwrap_or_else(|| {
            env_dir("SDKMAN_DIR")
                .unwrap_or_else(|| user.join(".sdkman"))
                .join("candidates")
        });
        found.installations(&sdkman.join("java"));
        found.installations(&sdkman.join("maven"));
        let jenv = env_dir("JENV_ROOT").unwrap_or_else(|| user.join(".jenv"));
        found.installations(&jenv.join("versions"));
        found.idea(&user);
    }
    #[cfg(unix)]
    {
        for dir in [
            "/Library/Java/JavaVirtualMachines",
            "/usr/lib/jvm",
            "/usr/java",
            "/usr/local/java",
            "/usr/local/maven",
            "/usr/share/maven",
            "/opt/java",
            "/opt/maven",
        ] {
            found.installations(Path::new(dir));
        }
        for dir in children(Path::new("/opt")) {
            // Homebrew's shared bin directory contains links to many products.
            if !named(&dir, "homebrew") {
                found.detect(&dir);
            }
        }
        for prefix in ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"] {
            let prefix = Path::new(prefix);
            found.path_entry(&prefix.join("bin"));
            for dir in children(&prefix.join("opt")) {
                let name = dir.file_name().unwrap_or_default().to_string_lossy();
                if name.starts_with("openjdk") || name.starts_with("maven") {
                    found.detect(&dir);
                }
            }
        }
        found.path_entry(Path::new("/usr/bin"));
    }
    #[cfg(windows)]
    {
        registry::discover(&mut found);
        for key in [
            "ProgramW6432",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "LOCALAPPDATA",
        ] {
            let Some(dir) = env_dir(key) else { continue };
            let root = if key == "LOCALAPPDATA" {
                dir.join("Programs")
            } else {
                dir
            };
            for vendor in [
                "Java",
                "Eclipse Adoptium",
                "AdoptOpenJDK",
                "Microsoft",
                "Amazon Corretto",
                "Zulu",
                "Azul Systems",
                "BellSoft",
                "Semeru",
                "SapMachine",
                "RedHat",
                "Apache",
                "Apache Software Foundation",
                "Maven",
            ] {
                found.installations(&root.join(vendor));
            }
            found.installations(&root);
        }
    }
    found.tools
}

/// Custom scans are strictly bounded, including when a folder contains only files.
pub(super) fn tree(
    root: &Path,
    deep: bool,
    progress: &mut dyn FnMut(usize) -> bool,
) -> Result<Vec<Tool>, String> {
    use std::collections::VecDeque;
    if !local(root) {
        return Err("请选择本机目录".into());
    }
    let root = normalize(root);
    if !local(&root) || root.parent().is_none() || !root.is_dir() {
        return Err("不支持磁盘根目录或不可访问的目录".into());
    }
    let max_depth = if deep { 8 } else { 1 };
    let mut pending = VecDeque::from([(root, 0)]);
    let mut found = Found::default();
    let mut visited = 0;
    let mut entries_seen = 0;
    while let Some((dir, depth)) = pending.pop_front() {
        visited += 1;
        if !progress(visited) {
            return Err("已取消扫描".into());
        }
        if found.detect(&dir) || depth >= max_depth {
            continue;
        }
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(_) if depth > 0 => continue,
            Err(_) => return Err("无权读取该目录".into()),
        };
        for entry in entries {
            entries_seen += 1;
            if entries_seen > 65_536 {
                return Err("目录内容过多，请缩小扫描范围".into());
            }
            if entries_seen % 256 == 0 && !progress(visited) {
                return Err("已取消扫描".into());
            }
            let Ok(entry) = entry else { continue };
            if !entry.file_type().is_ok_and(|ty| ty.is_dir()) {
                continue;
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
                if !entry
                    .metadata()
                    .is_ok_and(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)
                {
                    continue;
                }
            }
            if matches!(
                entry.file_name().to_str(),
                Some(".git" | "node_modules" | ".svn" | ".hg")
            ) {
                continue;
            }
            if visited + pending.len() >= 4096 {
                return Err("子目录过多，请缩小扫描范围".into());
            }
            pending.push_back((entry.path(), depth + 1));
        }
    }
    Ok(found.tools)
}

#[cfg(windows)]
mod registry {
    use super::{Found, Path};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::System::Registry::*;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    // Always close keys, including when a vendor subtree reaches the scan cap.
    struct Key(HKEY);
    impl Drop for Key {
        fn drop(&mut self) {
            unsafe { RegCloseKey(self.0) };
        }
    }

    fn visit(
        found: &mut Found,
        parent: HKEY,
        name: &[u16],
        view: u32,
        depth: usize,
        budget: &mut usize,
    ) {
        if *budget == 0 {
            return;
        }
        let mut handle = null_mut();
        if unsafe { RegOpenKeyExW(parent, name.as_ptr(), 0, KEY_READ | view, &mut handle) } != 0 {
            return;
        }
        let key = Key(handle);
        *budget -= 1;
        for value in ["JavaHome", "Path", "InstallationPath"] {
            let mut data = [0u16; 2048];
            let mut size = std::mem::size_of_val(&data) as u32;
            let status = unsafe {
                RegGetValueW(
                    key.0,
                    null(),
                    wide(value).as_ptr(),
                    RRF_RT_REG_SZ,
                    null_mut(),
                    data.as_mut_ptr().cast(),
                    &mut size,
                )
            };
            if status == 0 && size >= 2 {
                if let Ok(path) = String::from_utf16(&data[..size as usize / 2 - 1]) {
                    found.detect(Path::new(&path));
                }
            }
        }
        if depth == 0 {
            return;
        }
        for i in 0..128 {
            if *budget == 0 {
                break;
            }
            let mut child = [0u16; 256];
            let mut size = child.len() as u32;
            let status = unsafe {
                RegEnumKeyExW(
                    key.0,
                    i,
                    child.as_mut_ptr(),
                    &mut size,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    null_mut(),
                )
            };
            if status != 0 {
                break;
            }
            visit(found, key.0, &child, view, depth - 1, budget);
        }
    }

    pub(super) fn discover(found: &mut Found) {
        let mut budget = 512;
        for hive in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            for view in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
                for prefix in [
                    r"JavaSoft\JDK",
                    r"JavaSoft\Java Development Kit",
                    r"Eclipse Adoptium\JDK",
                    r"AdoptOpenJDK\JDK",
                    r"Microsoft\JDK",
                    r"Azul Systems\Zulu",
                    r"Amazon Corretto\JDK",
                    r"BellSoft\Liberica",
                ] {
                    visit(
                        found,
                        hive,
                        &wide(&format!(r"SOFTWARE\{prefix}")),
                        view,
                        3,
                        &mut budget,
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn executable(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"fixture, never executed").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn jdk(home: &Path) {
        for name in [JAVA, JAVAC] {
            executable(&home.join("bin").join(name));
        }
        fs::write(
            home.join("release"),
            "JAVA_VERSION=\"17.0.9\"\nIMPLEMENTOR=\"Eclipse Adoptium\"\nOS_ARCH=\"aarch64\"",
        )
        .unwrap();
    }

    #[test]
    fn named_versions_ignore_architectures_build_years_and_paths() {
        for (input, expected) in [
            ("1.8.0_392", 8),
            ("openjdk-21", 21),
            ("JDK17", 17),
            ("jdk1.8", 8),
            ("corretto-11", 11),
            ("zulu-8", 8),
            ("x64 JDK 21.0.3+9", 21),
            ("temurin-17 (2)", 17),
        ] {
            assert_eq!(major(input), Some(expected), "{input}");
        }
        for name in [
            "custom-x64",
            "arm64",
            "x86_64",
            "aarch64",
            "2026",
            "D:\\SDK\\jdk-17",
            "/opt/jdk-11",
            "product128",
        ] {
            assert_eq!(major(name), None, "{name}");
        }
    }

    #[test]
    fn mac_bundle_and_bin_paths_resolve_to_actual_home_and_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("Contents/Home");
        jdk(&home);
        let found = inspect(Kind::Jdk, dir.path());
        assert_eq!(found.issue, None);
        assert_eq!(found.home, normalize(&home));
        assert_eq!(found.major, Some(17));
        assert_eq!(found.version, "17.0.9");
        assert_eq!(found.vendor, "Eclipse Adoptium");
        assert_eq!(found.arch, "aarch64");
        assert_eq!(
            inspect(Kind::Jdk, &home.join("bin").join(JAVA)).home,
            found.home
        );
        fs::remove_file(home.join("release")).unwrap();
        fs::write(home.join("version.txt"), "java version \"1.8.0_372\"").unwrap();
        let old = inspect(Kind::Jdk, &home);
        assert_eq!(old.major, Some(8));
        assert_eq!(old.version, "1.8.0_372");
    }

    #[test]
    fn report_partial_jdk_without_accepting_a_jre() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("incomplete");
        executable(&home.join("bin").join(JAVA));
        let mut found = Found::default();
        found.installations(dir.path());
        assert_eq!(found.tools.len(), 1);
        assert!(found.tools[0].issue.as_ref().unwrap().contains(JAVAC));
        assert!(inspect(Kind::Jdk, &home.join("missing")).issue.is_some());
        assert!(inspect(Kind::Jdk, Path::new("relative")).issue.is_some());
    }

    #[test]
    fn path_only_maven_and_distribution_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("wrappers");
        executable(&path.join(MVN));
        let mut found = Found::default();
        found.path_entry(&path);
        assert_eq!(found.tools.len(), 1);
        assert_eq!(found.tools[0].kind, Kind::Maven);
        assert_eq!(
            maven_program(&found.tools[0].home),
            normalize(&path.join(MVN))
        );
        let dist = dir.path().join("apache-maven-3.8.1");
        executable(&dist.join("bin").join(MVN));
        assert_eq!(inspect(Kind::Maven, &dist).version, "3.8.1");
        fs::create_dir(dist.join("lib")).unwrap();
        fs::write(dist.join("lib/maven-core-3.9.9.jar"), []).unwrap();
        let mvn = inspect(Kind::Maven, &dist.join("bin"));
        assert_eq!(mvn.version, "3.9.9");
        assert_eq!(mvn.issue, None);
    }

    #[test]
    fn idea_aliases_merge_with_existing_home_without_loading_other_sdk_types() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("JDK 17");
        jdk(&home);
        let table = dir.path().join("jdk.table.xml");
        fs::write(&table, r#"<application><component name="ProjectJdkTable">
            <jdk><name value="work &amp; dev"/><type value="JavaSDK"/><homePath value="$USER_HOME$/JDK 17"/></jdk>
            <jdk><name value="other"/><type value="Python SDK"/><homePath value="$USER_HOME$/JDK 17"/></jdk>
            <jdk><name value="company"/><homePath value="$USER_HOME$/JDK 17"/></jdk>
            </component></application>"#).unwrap();
        let mut found = Found::default();
        found.installations(dir.path());
        found.idea_table(&table, dir.path());
        found.idea_table(&table, dir.path());
        assert_eq!(found.tools.len(), 1);
        assert_eq!(found.tools[0].aliases, ["work & dev", "company"]);
    }

    #[test]
    fn shallow_deep_cancel_and_root_guard() {
        let dir = tempfile::tempdir().unwrap();
        jdk(&dir.path().join("a/b"));
        executable(&dir.path().join("maven/bin").join(MVN));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.path(), dir.path().join("cycle")).unwrap();
            std::os::unix::fs::symlink(dir.path().join("a/b"), dir.path().join("alias")).unwrap();
            fs::create_dir_all(dir.path().join("fake/Contents")).unwrap();
            std::os::unix::fs::symlink(
                dir.path().join("a/b"),
                dir.path().join("fake/Contents/Home"),
            )
            .unwrap();
            std::os::unix::fs::symlink(dir.path().join("a/b/bin"), dir.path().join("fake/bin"))
                .unwrap();
        }
        let shallow = tree(dir.path(), false, &mut |_| true).unwrap();
        assert_eq!(shallow.len(), 1);
        assert_eq!(shallow[0].kind, Kind::Maven);
        assert_eq!(tree(dir.path(), true, &mut |_| true).unwrap().len(), 2);
        assert!(tree(dir.path(), true, &mut |n| n < 2).is_err());
        assert!(tree(dir.path().ancestors().last().unwrap(), true, &mut |_| true).is_err());
        let nested = dir
            .path()
            .join("one/two/three/four/five/six/seven/eight/nine");
        jdk(&nested);
        assert_eq!(tree(dir.path(), true, &mut |_| true).unwrap().len(), 2);
    }
}
