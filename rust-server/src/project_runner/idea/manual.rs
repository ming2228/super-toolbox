use super::*;
use regex::Regex;
use serde_json::{json, Value};

type Variables = BTreeMap<String, Option<String>>;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Draft {
    name: String,
    module: String,
    main_class: String,
    profile: String,
    jdk: String,
    settings: String,
    work_dir: String,
    spring_profile: String,
    build_env: Variables,
    run_env: Variables,
    shorten_command_line: Option<Mode>,
    build_log_encoding: Option<Encoding>,
    run_log_encoding: Option<Encoding>,
    vm_options: Option<Vec<String>>,
    args: Option<Vec<String>>,
}

// Suggestions are best effort. Never traverse links or read unlimited source
// trees, and allow manually entering classes in nonstandard source layouts.
pub(crate) fn discover(
    root: &Path,
    profile: Option<&str>,
    module: Option<&str>,
) -> Result<Value, String> {
    let mut reactor = Reactor::default();
    let selected = profile.unwrap_or("default").trim();
    if !selected.is_empty() && !profile_name(selected) {
        return Err("Maven Profile 无效".into());
    }
    reactor.visit(root, root, 0, selected)?;
    let profile = if profile.is_some() || reactor.profiles.contains(selected) {
        selected
    } else {
        ""
    };
    let main = Regex::new(r"\b(?:public\s+static|static\s+public)\s+(?:final\s+)?void\s+main\s*\(\s*(?:final\s+)?(?:java\.lang\.)?String\s*(?:\[\s*\]|\.\.\.|\w+\s*\[\s*\])").unwrap();
    let mut mains = BTreeSet::new();
    let mut remaining = 128 * 1024 * 1024u64;
    let mut entries = 20_000;
    'modules: for module in reactor.modules.keys() {
        let base = root.join(module).join("src/main/java");
        if base.canonicalize().ok().as_ref() != Some(&base) {
            continue;
        }
        let mut dirs = vec![base.clone()];
        while let Some(dir) = dirs.pop() {
            let Ok(items) = fs::read_dir(dir) else {
                continue;
            };
            for item in items.flatten() {
                if entries == 0 || mains.len() >= 512 {
                    break 'modules;
                }
                entries -= 1;
                let Ok(kind) = item.file_type() else { continue };
                let path = item.path();
                if kind.is_dir() {
                    dirs.push(path);
                    continue;
                }
                if !kind.is_file() || path.extension().is_none_or(|ext| ext != "java") {
                    continue;
                }
                let Ok(meta) = item.metadata() else { continue };
                if meta.len() > remaining.min(1024 * 1024) {
                    continue;
                }
                remaining -= meta.len();
                let Ok(source) = fs::read_to_string(&path) else {
                    continue;
                };
                if !main.is_match(&source) {
                    continue;
                }
                let Ok(relative) = path.strip_prefix(&base) else {
                    continue;
                };
                let class = relative
                    .with_extension("")
                    .to_string_lossy()
                    .replace(['/', '\\'], ".");
                if valid_class(&class) {
                    mains.insert((module, class));
                }
            }
        }
    }
    let mains: Vec<_> = mains
        .into_iter()
        .map(|(module, class)| json!({"module":module, "mainClass":class}))
        .collect();
    let required = reactor.required(module.unwrap_or("."));
    let suggested = reactor.suggested.difference(&required).collect::<Vec<_>>();
    Ok(
        json!({"modules":reactor.modules.keys().collect::<Vec<_>>(), "mains":mains,
        "profile":profile,"profiles":reactor.profiles,"required":required,"suggested":suggested,"optional":reactor.optional}),
    )
}

fn variables(input: Variables, previous: Option<&Env>) -> Result<Env, String> {
    let mut env = Env::new();
    let mut names = BTreeSet::new();
    for (key, value) in input {
        check_env_key(&key)?;
        if cfg!(windows) && !names.insert(key.to_ascii_uppercase()) {
            return Err("环境变量名称重复".into());
        }
        let value = value
            .or_else(|| previous?.get(&key).cloned())
            .ok_or("新增环境变量需要填写值")?;
        if value.contains('\0') {
            return Err("环境变量值不能包含空字符".into());
        }
        env.insert(key, value);
    }
    Ok(env)
}

pub(crate) fn profile_name(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

pub(crate) fn apply(root: &Path, draft: Draft, old: Option<&Config>) -> Result<Config, String> {
    apply_with_refs(root, draft, old, &mut Vec::new())
}

pub(crate) fn apply_with_refs(
    root: &Path,
    draft: Draft,
    old: Option<&Config>,
    unresolved: &mut Vec<String>,
) -> Result<Config, String> {
    let name = draft.name.trim();
    let main_class = draft.main_class.trim();
    let profile = draft.profile.trim();
    let spring_profile = draft.spring_profile.trim();
    let jdk = draft.jdk.trim();
    if name.is_empty() || name.chars().any(char::is_control) {
        return Err("请填写有效的运行配置名称".into());
    }
    if !valid_class(main_class) {
        return Err("启动类无效".into());
    }
    if jdk.contains(['/', '\\']) || jdk.chars().any(char::is_control) {
        return Err("请填写 JDK 版本或名称".into());
    }
    if !profile.is_empty() && !profile_name(profile) {
        return Err("Maven Profile 无效".into());
    }
    if !spring_profile.is_empty() && !spring_profile.split(',').all(profile_name) {
        return Err("Spring Profile 无效".into());
    }

    let mut reactor = Reactor::default();
    reactor.visit(root, root, 0, profile)?;
    if !reactor.modules.contains_key(&draft.module) {
        return Err("请选择项目中的 Maven 模块".into());
    }
    let work = inside(root, Path::new(draft.work_dir.trim()))?;
    if !work.is_dir() {
        return Err(PATH_ERROR.into());
    }
    let build_env = variables(draft.build_env, old.map(|c| &c.build_env))?;
    let run_env = variables(draft.run_env, old.map(|c| &c.run_env))?;
    unresolved.retain(|key| !reactor.optional.contains(key) && !reactor.suggested.contains(key));
    let missing = reactor.missing(&build_env, &draft.module);
    let vm_options = draft
        .vm_options
        .or_else(|| old.map(|c| c.vm_options.clone()))
        .unwrap_or_default();
    let args = draft
        .args
        .or_else(|| old.map(|c| c.args.clone()))
        .unwrap_or_default();
    check_args(&vm_options)?;
    check_args(&args)?;
    if !vm_options.iter().all(|s| vm_allowed(s)) {
        return Err("包含不支持的 JVM 参数".into());
    }

    Ok(Config {
        name: name.into(),
        module: draft.module,
        main_class: main_class.into(),
        jdk: jdk.into(),
        settings: settings_path(root, draft.settings.trim())?,
        profile: profile.into(),
        spring_profile: spring_profile.into(),
        build_log_encoding: draft
            .build_log_encoding
            .or_else(|| old.map(|c| c.build_log_encoding))
            .unwrap_or_default(),
        run_log_encoding: draft
            .run_log_encoding
            .or_else(|| old.map(|c| c.run_log_encoding))
            .unwrap_or_default(),
        shorten_command_line: draft
            .shorten_command_line
            .or_else(|| old.map(|c| c.shorten_command_line))
            .unwrap_or_default(),
        work_dir: work.to_str().ok_or(PATH_ERROR)?.into(),
        build_env,
        run_env,
        missing,
        vm_options,
        args,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("app/src/main/java/demo")).unwrap();
        fs::write(
            root.join("pom.xml"),
            "<project><modules><module>app</module></modules></project>",
        )
        .unwrap();
        fs::write(
            root.join("app/pom.xml"),
            r#"<project><profiles>
          <profile><id>default</id><properties><url>${env.JOOQ_URL}</url></properties></profile>
          <profile><id>dev</id><properties><url>${env.JOOQ_DEV}</url></properties></profile>
        </profiles></project>"#,
        )
        .unwrap();
        (dir, root)
    }

    fn draft() -> Draft {
        serde_json::from_value(json!({
            "name":"demo","mainClass":"demo.Main","module":"app","profile":"default",
            "springProfile":"dev,local","jdk":"17","workDir":"","settings":"",
            "runEnv":{},"buildEnv":{}
        }))
        .unwrap()
    }

    #[test]
    fn older_edits_keep_log_encodings() {
        let (_dir, root) = project();
        let mut initial = draft();
        initial.build_log_encoding = Some(Encoding::Gbk);
        initial.run_log_encoding = Some(Encoding::Utf8);
        let saved = apply(&root, initial, None).unwrap();
        let updated = apply(&root, draft(), Some(&saved)).unwrap();
        assert_eq!(updated.build_log_encoding, Encoding::Gbk);
        assert_eq!(updated.run_log_encoding, Encoding::Utf8);
    }

    #[test]
    fn discovers_maven_without_idea() {
        let (_dir, root) = project();
        let src = root.join("app/src/main/java/demo");
        fs::write(
            src.join("Main.java"),
            "package demo; class Main {public static void main(String[] args) {}}",
        )
        .unwrap();
        fs::write(src.join("Helper.java"), "package demo; class Helper {}").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(src.join("Main.java"), src.join("Link.java")).unwrap();
        assert_eq!(
            discover(&root, None, Some("app")).unwrap(),
            json!({
                "modules":[".","app"],"mains":[{"module":"app","mainClass":"demo.Main"}],
                "profile":"default","profiles":["default","dev"],"optional":[],"suggested":["JOOQ_URL"],"required":[]
            })
        );
    }

    #[test]
    fn profile_requirements_follow_active_properties_and_recheck_the_pom() {
        let (_dir, root) = project();
        let pom = root.join("app/pom.xml");
        fs::write(&pom, r#"<project>
            <properties>
                <endpoint>${env.BASE_URL}</endpoint>
                <env.COLOR>blue</env.COLOR><color>${env.COLOR}</color>
                <home>${env.JAVA_HOME}</home>
            </properties>
            <profiles>
                <profile><id>local</id>
                    <activation><activeByDefault>true</activeByDefault></activation>
                    <properties><endpoint>${env.LOCAL_URL}</endpoint></properties>
                </profile>
                <profile><id>ci</id>
                    <activation><property><name>env.CI</name></property></activation>
                    <properties><endpoint>${env.CI_URL}</endpoint></properties>
                    <build><plugins><plugin><artifactId>maven-enforcer-plugin</artifactId>
                    <executions><execution><goals><goal>enforce</goal></goals>
                    <configuration tag="${env.BUILD_TAG}"><rules>
                      <requireEnvironmentVariable><variableName>CI</variableName></requireEnvironmentVariable>
                    </rules></configuration></execution></executions></plugin></plugins></build>
                </profile>
            </profiles>
        </project>"#).unwrap();
        let local = discover(&root, None, Some("app")).unwrap();
        assert_eq!(local["profile"], "");
        assert_eq!(local["profiles"], json!(["ci", "local"]));
        assert_eq!(local["suggested"], json!(["LOCAL_URL"]));
        assert_eq!(local["optional"], json!(["CI", "COLOR"]));
        let ci = discover(&root, Some("ci"), Some("app")).unwrap();
        assert_eq!(ci["profile"], "ci");
        assert_eq!(ci["required"], json!(["CI"]));
        assert_eq!(ci["suggested"], json!(["BUILD_TAG", "CI_URL"]));
        assert_eq!(ci["optional"], json!(["COLOR"]));
        let mut draft = draft();
        draft.profile = "ci".into();
        draft.build_env.insert("CI".into(), Some("true".into()));
        let saved = apply(&root, draft, None).unwrap();
        assert!(saved.missing.is_empty());
        fs::write(pom, "<project><url>${env.NEW_URL}</url></project>").unwrap();
        assert!(build_missing(&root, &saved).unwrap().is_empty());
    }

    #[test]
    fn empty_profile_does_not_force_named_default() {
        let (_dir, root) = project();
        let view = discover(&root, Some(""), Some("app")).unwrap();
        assert_eq!(view["profile"], "");
        assert_eq!(view["required"], json!([]));
        assert!(discover(&root, Some("-Pbad"), Some("app")).is_err());
    }

    #[test]
    fn edits_without_revealing_or_mixing_variables() {
        let (_dir, root) = project();
        let mut first = draft();
        first
            .build_env
            .insert("JOOQ_URL".into(), Some("compile".into()));
        first.run_env.insert("JOOQ_URL".into(), Some("run".into()));
        first.run_env.insert("REMOVE".into(), Some("old".into()));
        first.vm_options = Some(vec![
            "-Xmx1g".into(),
            "-Dspring.profiles.active=test".into(),
        ]);
        first.args = Some(vec!["two words".into()]);
        let old = apply(&root, first, None).unwrap();
        assert!(old.missing.is_empty());
        assert_eq!(Path::new(&old.work_dir), root);
        let mut edit = draft();
        edit.build_env.insert("JOOQ_URL".into(), None);
        edit.run_env.insert("JOOQ_URL".into(), Some("new".into()));
        let saved = apply(&root, edit, Some(&old)).unwrap();
        assert_eq!(saved.build_env["JOOQ_URL"], "compile");
        assert_eq!(
            saved.run_env,
            Env::from([("JOOQ_URL".into(), "new".into())])
        );
        assert_eq!(saved.args, ["two words"]);
        assert_eq!(saved.vm_options, old.vm_options);
        let mut replace = draft();
        replace.args = Some(vec![]);
        replace.vm_options = Some(vec!["-ea".into()]);
        replace.profile = "dev".into();
        let updated = apply(&root, replace, Some(&saved)).unwrap();
        assert!(updated.missing.is_empty());
        assert!(updated.args.is_empty() && updated.build_env.is_empty());
        assert_eq!(updated.vm_options, ["-ea"]);
    }

    #[test]
    fn rejects_unsafe_inputs_without_echoing_values() {
        let (_dir, root) = project();
        let cases: &[fn(&mut Draft)] = &[
            |d| d.module = "../app".into(),
            |d| d.main_class = "-jar".into(),
            |d| d.work_dir = "..".into(),
            |d| d.settings = "../pom.xml".into(),
            |d| d.profile = "-Pprod".into(),
            |d| d.spring_profile = "dev, bad".into(),
            |d| d.vm_options = Some(vec!["-javaagent:hidden".into()]),
            |d| d.args = Some(vec!["--password=hidden".into()]),
            |d| d.args = Some(vec!["@hidden".into()]),
            |d| {
                d.run_env.insert("PATH".into(), Some("hidden".into()));
            },
            |d| {
                d.build_env.insert("UNKNOWN".into(), None);
            },
        ];
        for change in cases {
            let mut input = draft();
            change(&mut input);
            assert!(!apply(&root, input, None).err().unwrap().contains("hidden"));
        }
    }
}
