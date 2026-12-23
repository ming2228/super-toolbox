use super::{logs::Encoding, shorten::Mode};
use roxmltree::{Document, Node};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

pub(super) mod manual;
mod variables;

type Env = BTreeMap<String, String>;

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub(super) struct Config {
    pub(super) name: String,
    pub(super) module: String,
    pub(super) main_class: String,
    pub(super) jdk: String,
    pub(super) settings: String,
    pub(super) profile: String,
    #[serde(default)]
    pub(super) spring_profile: String,
    pub(super) work_dir: String,
    pub(super) build_env: Env,
    pub(super) run_env: Env,
    pub(super) missing: Vec<String>,
    #[serde(default)]
    pub(super) shorten_command_line: Mode,
    #[serde(default)]
    pub(super) build_log_encoding: Encoding,
    #[serde(default)]
    pub(super) run_log_encoding: Encoding,
    pub(super) vm_options: Vec<String>,
    pub(super) args: Vec<String>,
}

const PATH_ERROR: &str = "项目配置路径不存在或超出项目目录";
const XML_ERROR: &str = "无法读取 IDEA 或 Maven XML 配置";

fn inside(root: &Path, path: &Path) -> Result<PathBuf, String> {
    // IDEA uses forward slashes even after an expanded Windows verbatim prefix.
    #[cfg(windows)]
    let normalized = path.as_os_str().to_string_lossy().replace('/', "\\");
    #[cfg(windows)]
    let path = Path::new(&normalized);
    let real = root.join(path).canonicalize().map_err(|_| PATH_ERROR)?;
    if !real.starts_with(root) {
        return Err(PATH_ERROR.into());
    }
    Ok(real)
}

fn xml(root: &Path, file: &Path) -> Result<String, String> {
    let path = inside(root, file)?;
    let meta = fs::metadata(&path).map_err(|_| XML_ERROR)?;
    if !meta.is_file() || meta.len() > 8 * 1024 * 1024 {
        return Err(XML_ERROR.into());
    }
    fs::read_to_string(path).map_err(|_| XML_ERROR.into())
}

fn optional_xml(root: &Path, file: &str) -> Result<String, String> {
    match root.join(file).try_exists() {
        Ok(false) => Ok("<project/>".into()),
        Ok(true) => xml(root, Path::new(file)),
        Err(_) => Err(XML_ERROR.into()),
    }
}

fn parse(text: &str) -> Result<Document<'_>, String> {
    Document::parse(text).map_err(|_| XML_ERROR.into())
}

fn children<'a, 'b>(node: Node<'a, 'b>, tag: &'static str) -> impl Iterator<Item = Node<'a, 'b>> {
    node.children().filter(move |n| n.has_tag_name(tag))
}

fn field<'a, 'b>(node: Node<'a, 'b>, tag: &'static str) -> &'a str {
    children(node, tag)
        .next()
        .and_then(|n| n.text())
        .unwrap_or_default()
        .trim()
}

fn option<'a, 'b>(node: Node<'a, 'b>, key: &str) -> &'a str {
    children(node, "option")
        .find(|n| n.attribute("name") == Some(key))
        .and_then(|n| n.attribute("value"))
        .unwrap_or_default()
}

#[derive(Default)]
struct Reactor {
    modules: BTreeMap<String, String>,
    suggested: BTreeSet<String>,
    checks: BTreeMap<String, BTreeSet<String>>,
    optional: BTreeSet<String>,
    profiles: BTreeSet<String>,
}

pub(super) fn module_paths(root: &Path, profile: &str) -> Result<Vec<String>, String> {
    let mut reactor = Reactor::default();
    reactor.visit(root, root, 0, profile)?;
    Ok(reactor.modules.into_keys().collect())
}

impl Reactor {
    fn visit(
        &mut self,
        root: &Path,
        dir: &Path,
        depth: usize,
        selected: &str,
    ) -> Result<(), String> {
        if depth > 32 || self.modules.len() >= 512 {
            return Err("Maven 模块过多或嵌套过深".into());
        }
        let dir = inside(root, dir)?;
        let relative = dir.strip_prefix(root).map_err(|_| PATH_ERROR)?;
        let key = if relative.as_os_str().is_empty() {
            ".".into()
        } else {
            relative.to_str().ok_or(PATH_ERROR)?.replace('\\', "/")
        };
        if key.starts_with(['-', '!', '+', '?', ':']) || key.contains([',', ':', '\n', '\r']) {
            return Err("Maven 模块路径无效".into());
        }
        if self.modules.contains_key(&key) {
            return Ok(());
        }
        let text = xml(root, &dir.join("pom.xml"))?;
        let doc = parse(&text)?;
        let project = doc.root_element();
        if !project.has_tag_name("project") {
            return Err(XML_ERROR.into());
        }
        self.modules
            .insert(key.clone(), field(project, "artifactId").into());
        // Maven suppresses activeByDefault only when another profile in this POM is active.
        let profiles: Vec<_> = children(project, "profiles")
            .flat_map(|p| children(p, "profile"))
            .collect();
        let mut active = vec![project];
        for &profile in &profiles {
            let id = field(profile, "id");
            if manual::profile_name(id) {
                self.profiles.insert(id.into());
                if selected == id {
                    active.push(profile);
                }
            }
            for activation in children(profile, "activation") {
                for property in children(activation, "property") {
                    if let Some(key) = field(property, "name")
                        .trim_start_matches('!')
                        .strip_prefix("env.")
                    {
                        self.record(key, false);
                    }
                }
            }
        }
        if active.len() == 1 {
            active.extend(profiles.into_iter().filter(|p| {
                children(*p, "activation")
                    .any(|a| field(a, "activeByDefault").eq_ignore_ascii_case("true"))
            }));
        }
        // Merge properties first so overridden references do not leak into requirements.
        let mut properties = BTreeMap::new();
        for &scope in &active {
            for property in
                children(scope, "properties").flat_map(|p| p.children().filter(Node::is_element))
            {
                properties.insert(property.tag_name().name(), property);
            }
        }
        for &scope in &active {
            for module in children(scope, "modules").flat_map(|m| children(m, "module")) {
                let module = module.text().unwrap_or_default().trim();
                if module.is_empty() {
                    return Err(PATH_ERROR.into());
                }
                self.visit(root, &dir.join(module), depth + 1, selected)?;
            }
        }
        self.collect_variables(&key, &active, &properties);
        Ok(())
    }

    fn record(&mut self, key: &str, suggested: bool) {
        if check_env_key(key).is_err() {
            return;
        }
        if suggested {
            self.optional.remove(key);
            self.suggested.insert(key.into());
        } else if !self.suggested.contains(key) {
            self.optional.insert(key.into());
        }
    }

    fn missing(&self, env: &Env, module: &str) -> Vec<String> {
        self.required(module)
            .iter()
            .filter(|k| env.get(*k).is_none_or(|v| v.trim().is_empty()))
            .cloned()
            .collect()
    }

    fn resolve(&self, name: &str) -> Result<String, String> {
        let name = name.strip_suffix(".main").unwrap_or(name);
        let mut matches = self.modules.iter().filter(|(path, id)| {
            path.as_str() == name
                || id.as_str() == name
                || path.rsplit('/').next() == Some(name)
                || (self.modules.len() == 1 && !name.contains(['/', '\\', ':']) && name != "..")
        });
        let error = "无法唯一匹配 IDEA 的 Maven 模块";
        let (path, _) = matches.next().ok_or(error)?;
        if matches.next().is_some() {
            return Err(error.into());
        }
        Ok(path.clone())
    }
}

pub(super) fn build_missing(root: &Path, c: &Config) -> Result<Vec<String>, String> {
    let mut reactor = Reactor::default();
    reactor.visit(root, root, 0, &c.profile)?;
    Ok(reactor.missing(&c.build_env, &c.module))
}

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && !key.starts_with(|c: char| c.is_ascii_digit())
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn put(env: &mut Env, node: Node<'_, '_>, attr: &str) -> Result<(), String> {
    let key = node.attribute(attr).unwrap_or_default();
    check_env_key(key)?;
    env.insert(
        key.into(),
        node.attribute("value").unwrap_or_default().into(),
    );
    Ok(())
}

fn check_env_key(key: &str) -> Result<(), String> {
    let upper = key.to_ascii_uppercase();
    if !valid_key(key)
        || matches!(
            upper.as_str(),
            "PATH"
                | "HOME"
                | "SHELL"
                | "BASH_ENV"
                | "ENV"
                | "IFS"
                | "CLASSPATH"
                | "COMSPEC"
                | "PATHEXT"
                | "JAVA_HOME"
                | "JAVA_TOOL_OPTIONS"
                | "JDK_JAVA_OPTIONS"
                | "_JAVA_OPTIONS"
                | "JAVACMD"
                | "JDK_JAVAC_OPTIONS"
                | "JAVA_OPTS"
                | "M2_HOME"
                | "USERPROFILE"
                | "SYSTEMROOT"
        )
        || upper.starts_with("MAVEN_")
        || upper.starts_with("LD_")
        || upper.starts_with("DYLD_")
    {
        return Err("环境变量名称无效或可能改变执行环境".into());
    }
    Ok(())
}

// Preserve Windows path separators, empty quoted arguments and literal shell syntax.
fn tokens(input: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut quote = None;
    let mut started = false;
    let mut token = String::new();
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if quote.is_none() && c.is_whitespace() {
            if started {
                out.push(std::mem::take(&mut token));
                started = false;
            }
            continue;
        }
        started = true;
        if quote == Some(c) {
            quote = None;
        } else if quote.is_none() && matches!(c, '\'' | '"') {
            quote = Some(c);
        } else if c == '\\'
            && quote != Some('\'')
            && chars.peek().is_some_and(|&next| {
                next == '"' || (quote.is_none() && (next == '\'' || next.is_whitespace()))
            })
        {
            token.push(chars.next().unwrap());
        } else {
            token.push(c);
        }
    }
    if quote.is_some() {
        return Err("参数的引号未闭合".into());
    }
    if started {
        out.push(token)
    }
    check_args(&out)?;
    Ok(out)
}

fn check_args(out: &[String]) -> Result<(), String> {
    if out.iter().any(|v| v.contains('\0')) {
        return Err("参数不能包含空字符".into());
    }
    if out.iter().any(|v| v.starts_with('@')) {
        return Err("不支持 Java 参数文件".into());
    }
    // Arguments appear in the OS process list even when our log is redacted.
    if out.iter().any(|arg| {
        let key = arg
            .split('=')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        (arg.starts_with('-') || arg.contains('='))
            && [
                "password",
                "passwd",
                "token",
                "secret",
                "credential",
                "api-key",
                "apikey",
                "private-key",
                "jooq",
            ]
            .iter()
            .any(|part| key.contains(part))
    }) {
        return Err("请将敏感参数改用环境变量，避免出现在系统进程列表".into());
    }
    Ok(())
}

fn vm_allowed(arg: &str) -> bool {
    if let Some(prop) = arg.strip_prefix("-D") {
        let key = prop.split('=').next().unwrap_or_default();
        return !key.is_empty()
            && !key.starts_with("java.")
            && !key.starts_with("jdk.")
            && !key.starts_with("sun.");
    }
    matches!(arg, "-ea" | "-da" | "-server" | "-client" | "-noverify")
        || ["-Xms", "-Xmx", "-Xss"].iter().any(|prefix| {
            arg.strip_prefix(prefix).is_some_and(|size| {
                !size.is_empty()
                    && size
                        .bytes()
                        .all(|x| x.is_ascii_digit() || b"kKmMgG".contains(&x))
            })
        })
        || ["-XX:+", "-XX:-"]
            .iter()
            .any(|prefix| arg.strip_prefix(prefix).is_some_and(valid_key))
}

fn settings_path(root: &Path, value: &str) -> Result<String, String> {
    if value.is_empty() {
        return Ok(String::new());
    }
    let home = std::env::home_dir();
    let mut path = value.replace("$PROJECT_DIR$", root.to_str().ok_or(PATH_ERROR)?);
    if let Some(home) = &home {
        path = path.replace("$USER_HOME$", home.to_str().ok_or(PATH_ERROR)?);
        let common = home.join(".m2/settings.xml");
        if Path::new(&path) == common
            && common.is_file()
            && common.canonicalize().ok().as_ref() == Some(&common)
        {
            return Ok(path);
        }
    }
    let file = inside(root, Path::new(&path))?;
    if !file.is_file() || file.extension().is_none_or(|ext| ext != "xml") {
        return Err("Maven settings 文件无效".into());
    }
    Ok(file.to_str().ok_or(PATH_ERROR)?.into())
}

// Store a portable requirement even if IDEA points at another machine's SDK.
fn sdk_requirement(name: &str) -> String {
    if !name.contains(['/', '\\']) {
        return name.trim().to_owned();
    }
    name.rsplit(['/', '\\'])
        .filter(|s| {
            !s.is_empty() && !matches!(*s, "Home" | "Contents" | "bin" | "java" | "java.exe")
        })
        .next()
        .and_then(super::environment::major)
        .map(|v| v.to_string())
        .unwrap_or_else(|| "IDEA 自定义 JDK".into())
}

fn valid_class(name: &str) -> bool {
    name.split('.')
        .all(|part| valid_key(&part.replace('$', "_")))
}

pub(super) fn read(root: &Path) -> Result<Vec<Config>, String> {
    let workspace = optional_xml(root, ".idea/workspace.xml")?;
    let misc = optional_xml(root, ".idea/misc.xml")?;
    let mut build_env = Env::new();
    let mut settings = String::new();
    let mut jdk = String::new();
    for text in [&workspace, &misc] {
        let doc = parse(text)?;
        for component in children(doc.root_element(), "component") {
            match component.attribute("name") {
                Some("MavenRunner") => {
                    for map in component.descendants().filter(|n| {
                        n.has_tag_name("option")
                            && n.attribute("name") == Some("environmentProperties")
                    }) {
                        for entry in map.descendants().filter(|n| n.has_tag_name("entry")) {
                            put(&mut build_env, entry, "key")?;
                        }
                    }
                }
                Some("MavenImportPreferences" | "MavenGeneralSettings") => {
                    for node in component.descendants().filter(|n| {
                        n.has_tag_name("option") && n.attribute("name") == Some("userSettingsFile")
                    }) {
                        settings =
                            settings_path(root, node.attribute("value").unwrap_or_default())?;
                    }
                }
                Some("ProjectRootManager") => {
                    jdk = component
                        .attribute("project-jdk-name")
                        .unwrap_or_default()
                        .into()
                }
                _ => {}
            }
        }
    }
    let mut reactor = Reactor::default();
    reactor.visit(root, root, 0, "default")?;
    let mut files = Vec::new();
    for dir in [".idea/runConfigurations", ".run"] {
        if !root.join(dir).try_exists().map_err(|_| PATH_ERROR)? {
            continue;
        }
        for item in fs::read_dir(inside(root, Path::new(dir))?).map_err(|_| PATH_ERROR)? {
            let path = item.map_err(|_| PATH_ERROR)?.path();
            if path.extension().is_some_and(|ext| ext == "xml") {
                files.push(path)
            }
        }
    }
    files.sort();
    let mut configs = Vec::new();
    for source in std::iter::once(Ok(workspace)).chain(files.iter().map(|p| xml(root, p))) {
        let source = source?;
        let doc = parse(&source)?;
        for node in doc.descendants().filter(|n| {
            n.has_tag_name("configuration")
                && n.attribute("default") != Some("true")
                && matches!(
                    n.attribute("type"),
                    Some("Application" | "SpringBoot" | "SpringBootApplicationConfigurationType")
                )
                && n.parent().is_some_and(|p| {
                    matches!(
                        p.attribute("name"),
                        Some("RunManager" | "ProjectRunConfigurationManager")
                    )
                })
        }) {
            let main_class = ["MAIN_CLASS_NAME", "SPRING_BOOT_MAIN_CLASS"]
                .into_iter()
                .map(|k| option(node, k))
                .find(|v| !v.is_empty())
                .unwrap_or_default();
            if !valid_class(main_class) {
                return Err("IDEA 启动类无效".into());
            }
            let module = reactor.resolve(
                children(node, "module")
                    .next()
                    .and_then(|m| m.attribute("name"))
                    .unwrap_or_default(),
            )?;
            let mut run_env = Env::new();
            for env in children(node, "envs").flat_map(|n| children(n, "env")) {
                put(&mut run_env, env, "name")?;
            }
            let module_dir = root.join(&module);
            let expand = |s: &str| {
                s.replace("$PROJECT_DIR$", &root.to_string_lossy())
                    .replace("$MODULE_WORKING_DIR$", &module_dir.to_string_lossy())
            };
            let work = inside(root, Path::new(&expand(option(node, "WORKING_DIRECTORY"))))?;
            if !work.is_dir() {
                return Err(PATH_ERROR.into());
            }
            let vm_options: Vec<_> = tokens(option(node, "VM_PARAMETERS"))?
                .iter()
                .map(|s| expand(s))
                .collect();
            if !vm_options.iter().all(|s| vm_allowed(s)) {
                return Err("IDEA 中包含不支持的 JVM 参数".into());
            }
            let shorten = children(node, "shortenClasspath")
                .find_map(|n| n.attribute("name"))
                .unwrap_or_else(|| option(node, "SHORTEN_COMMAND_LINE"));
            let missing = reactor.missing(&build_env, &module);
            configs.push(Config {
                shorten_command_line: Mode::idea(shorten),
                build_log_encoding: Encoding::Auto,
                run_log_encoding: Encoding::Auto,
                spring_profile: option(node, "ACTIVE_PROFILES").into(),
                name: node.attribute("name").unwrap_or(main_class).into(),
                module,
                main_class: main_class.into(),
                jdk: {
                    let alt = option(node, "ALTERNATIVE_JRE_PATH").trim();
                    if option(node, "ALTERNATIVE_JRE_PATH_ENABLED").eq_ignore_ascii_case("true")
                        && !alt.is_empty()
                        && alt != "#PROJECT_JDK"
                    {
                        sdk_requirement(alt)
                    } else {
                        sdk_requirement(&jdk)
                    }
                },
                settings: settings.clone(),
                profile: if reactor.profiles.contains("default") {
                    "default"
                } else {
                    ""
                }
                .into(),
                work_dir: work.to_str().ok_or(PATH_ERROR)?.into(),
                build_env: build_env.clone(),
                run_env,
                missing,
                vm_options,
                args: tokens(option(node, "PROGRAM_PARAMETERS"))?
                    .iter()
                    .map(|s| expand(s))
                    .collect(),
            });
        }
    }
    let mut names = BTreeSet::new();
    if configs
        .iter()
        .any(|c| c.name.trim().is_empty() || !names.insert(&c.name))
    {
        return Err("IDEA 配置名称为空或重复，请先使用不同名称".into());
    }
    Ok(configs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn separates_build_and_runtime_and_selects_default_profile() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir(root.join(".idea")).unwrap();
        fs::create_dir(root.join("service")).unwrap();
        fs::write(root.join("pom.xml"),r#"<project xmlns="http://maven.apache.org/POM/4.0.0"><modules><module>service</module></modules></project>"#).unwrap();
        fs::write(root.join("service/pom.xml"),r#"<project><artifactId>app</artifactId><profiles>
          <profile><id>default</id><properties><url>${env.JOOQ_URL}</url><pass>${env.JOOQ_PASS}</pass></properties></profile>
          <profile><id>prod</id><properties><url>${env.JOOQ_PROD}</url></properties></profile>
        </profiles></project>"#).unwrap();
        fs::write(root.join("settings.xml"), "").unwrap();
        fs::write(
            root.join(".idea/misc.xml"),
            r#"<project><component name="ProjectRootManager" project-jdk-name="17"/></project>"#,
        )
        .unwrap();
        fs::write(root.join(".idea/workspace.xml"),r#"<project>
          <component name="MavenImportPreferences"><MavenGeneralSettings><option name="userSettingsFile" value="$PROJECT_DIR$/settings.xml"/></MavenGeneralSettings></component>
          <component name="MavenRunner"><option name="environmentProperties"><map><entry key="JOOQ_URL" value="build"/></map></option></component>
          <component name="RunManager"><configuration name="demo" type="Application">
            <module name="app"/><option name="MAIN_CLASS_NAME" value="demo.Main"/>
            <envs><env name="JOOQ_PASS" value="run"/></envs>
            <option name="WORKING_DIRECTORY" value="$MODULE_WORKING_DIR$"/>
            <shortenClasspath name="MANIFEST"/>
            <option name="VM_PARAMETERS" value="-Ddemo=&quot;two words&quot; -Xmx1g"/>
            <option name="PROGRAM_PARAMETERS" value="--mode 'a b' '' ; $HOME"/>
          </configuration></component></project>"#).unwrap();
        let config = read(&root).unwrap().pop().unwrap();
        assert_eq!(config.module, "service");
        assert_eq!(config.profile, "default");
        assert_eq!(config.jdk, "17");
        assert_eq!(config.settings, root.join("settings.xml").to_str().unwrap());
        assert_eq!(config.work_dir, root.join("service").to_str().unwrap());
        assert_eq!(
            config.build_env,
            Env::from([("JOOQ_URL".into(), "build".into())])
        );
        assert_eq!(
            config.run_env,
            Env::from([("JOOQ_PASS".into(), "run".into())])
        );
        assert!(config.missing.is_empty());
        assert_eq!(config.shorten_command_line, Mode::Manifest);
        assert_eq!(config.vm_options, ["-Ddemo=two words", "-Xmx1g"]);
        assert_eq!(config.args, ["--mode", "a b", "", ";", "$HOME"]);
    }

    #[test]
    fn standalone_shared_spring_configs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::write(root.join("pom.xml"), "<project/>").unwrap();
        for dir in [".run", ".idea/runConfigurations"] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("demo.run.xml"),format!(r#"<component name="ProjectRunConfigurationManager"><configuration type="SpringBootApplicationConfigurationType" name="{dir}">
              <option name="SPRING_BOOT_MAIN_CLASS" value="demo.Main"/><option name="ACTIVE_PROFILES" value="dev"/>
            </configuration></component>"#)).unwrap();
        }
        let configs = read(&root).unwrap();
        assert_eq!(configs.len(), 2);
        for config in configs {
            assert_eq!(config.module, ".");
            assert_eq!(config.profile, "");
            assert_eq!(config.spring_profile, "dev");
            assert!(config.vm_options.is_empty());
        }
    }

    #[test]
    fn rejects_unsafe_options_and_hides_values() {
        assert!(!vm_allowed("-javaagent:bad.jar"));
        assert!(!vm_allowed("-jar"));
        assert!(tokens("@args.txt").is_err());
        assert!(tokens("--api-token hidden").is_err());
        assert!(tokens("-Ddb.password=hidden").is_err());
        assert!(tokens("'unfinished").is_err());
        let xml = parse(r#"<env name="JAVA_TOOL_OPTIONS" value="fake-secret"/>"#).unwrap();
        let error = put(&mut Env::new(), xml.root_element(), "name").unwrap_err();
        assert!(!error.contains("fake-secret"));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_config_links_outside_project() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let project = root.join("project");
        fs::create_dir_all(project.join(".idea")).unwrap();
        fs::write(root.join("outside.xml"), "<project/>").unwrap();
        std::os::unix::fs::symlink(
            root.join("outside.xml"),
            project.join(".idea/workspace.xml"),
        )
        .unwrap();
        assert_eq!(read(&project).err().unwrap(), PATH_ERROR);
    }
}
