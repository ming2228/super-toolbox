// Shared project data never receives environment values. Resolve references
// only against the same trusted root, run name and environment scope.
use super::{files::Files, *};
type Env = BTreeMap<String, String>;
const PROJECT: &str = "project.json";
const LOCAL: &str = "local/overrides.json";

#[derive(Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Maven {
    settings: String,
    profile: String,
    env: Env,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Project {
    version: u8,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    jdk: String,
    #[serde(default)]
    maven: Maven,
}
#[derive(Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Local {
    #[serde(skip_serializing_if = "Option::is_none")]
    debug_port: Option<u16>,
    port: Option<u16>,
    settings: Option<String>,
    jdk: Option<String>,
    working_directory: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Overrides {
    version: u8,
    runs: BTreeMap<String, Local>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Run {
    version: u8,
    name: String,
    module: String,
    main_class: String,
    #[serde(default)]
    spring_profile: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    debug_spring_profile: String,
    #[serde(default)]
    working_directory: String,
    #[serde(default)]
    shorten_command_line: shorten::Mode,
    #[serde(default, skip_serializing_if = "logs::Encoding::is_auto")]
    build_log_encoding: logs::Encoding,
    #[serde(default, skip_serializing_if = "logs::Encoding::is_auto")]
    run_log_encoding: logs::Encoding,
    #[serde(default)]
    vm_options: Vec<String>,
    #[serde(default)]
    arguments: Vec<String>,
    #[serde(default)]
    env: Env,
    #[serde(skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    jdk: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    settings: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    build_env: Option<Env>,
}
fn decode<T: serde::de::DeserializeOwned>(name: &str, data: &[u8]) -> Result<T, String> {
    serde_json::from_slice(data)
        .map_err(|e| format!(".super-toolbox/{name} 配置无效（第 {} 行）", e.line()))
}
fn put(files: &mut Files, name: &str, value: &impl Serialize) -> Result<(), String> {
    let mut bytes = serde_json::to_vec_pretty(value).map_err(|_| "配置序列化失败")?;
    bytes.push(b'\n');
    files.insert(name.into(), bytes);
    Ok(())
}
fn local(files: &Files) -> Result<Overrides, String> {
    let v: Overrides = match files.get(LOCAL) {
        Some(data) => decode(LOCAL, data)?,
        None => Overrides {
            version: 1,
            runs: BTreeMap::new(),
        },
    };
    if v.version != 1 {
        return Err("本机配置版本不支持".into());
    }
    Ok(v)
}
fn project(files: &Files) -> Result<Project, String> {
    let p: Project = decode(
        PROJECT,
        files
            .get(PROJECT)
            .ok_or("缺少 .super-toolbox/project.json")?,
    )?;
    if p.version != 1 || p.kind != "maven" {
        return Err("仅支持 version 1 的 Maven 项目".into());
    }
    Ok(p)
}
fn relative(root: &Path, value: &str) -> Option<String> {
    if value.is_empty() {
        return Some(String::new());
    }
    Path::new(value).strip_prefix(root).ok().map(|r| {
        if r.as_os_str().is_empty() {
            ".".into()
        } else {
            r.to_string_lossy().replace('\\', "/")
        }
    })
}
fn refs(env: &Env, missing: &[String]) -> Env {
    env.keys()
        .chain(missing)
        .map(|k| (k.clone(), format!("${{secret:{k}}}")))
        .collect()
}
fn resolve(env: &Env, old: Option<&Env>, missing: &mut Vec<String>) -> Result<Env, String> {
    let mut out = Env::new();
    for (k, v) in env {
        if v.starts_with("${secret:") {
            if v != &format!("${{secret:{k}}}") {
                return Err("密钥引用必须与变量名一致".into());
            }
            if let Some(value) = old.and_then(|e| e.get(k)) {
                out.insert(k.clone(), value.clone());
            } else {
                missing.push(k.clone());
            }
        } else {
            out.insert(k.clone(), v.clone());
        }
    }
    Ok(out)
}

pub(super) fn parse(
    root: &Path,
    files: &Files,
    previous: &[Arc<Snapshot>],
) -> Result<Vec<Arc<Snapshot>>, String> {
    let p = project(files)?;
    let overrides = local(files)?;
    let mut result = vec![];
    let mut names = BTreeSet::new();
    for (file, bytes) in files.iter().filter(|(key, _)| key.starts_with("run/")) {
        let r: Run = decode(file, bytes)?;
        if r.version != 1 || r.name.trim() != r.name || !names.insert(r.name.clone()) {
            return Err(format!("{file} 版本或配置名称无效，名称必须唯一"));
        }
        let old = previous
            .iter()
            .find(|s| s.root == root && s.config.name == r.name);
        let scope = old.map(|s| &s.config);
        let defaults = Local::default();
        let local = overrides.runs.get(&r.name).unwrap_or(&defaults);
        let port = local.port.or(r.port);
        validate_debug(local.debug_port, &r.debug_spring_profile)?;
        if port == Some(0) {
            return Err("端口无效".into());
        }
        let mut missing_build = vec![];
        let mut missing_run = vec![];
        let build = resolve(
            r.build_env.as_ref().unwrap_or(&p.maven.env),
            scope.map(|c| &c.build_env),
            &mut missing_build,
        )?;
        let run = resolve(&r.env, scope.map(|c| &c.run_env), &mut missing_run)?;
        let draft=serde_json::from_value(json!({
            "name":r.name,"module":r.module,"mainClass":r.main_class,
            "settings":local.settings.as_ref().or(r.settings.as_ref()).unwrap_or(&p.maven.settings),
            "profile":r.profile.as_ref().unwrap_or(&p.maven.profile),"jdk":local.jdk.as_ref().or(r.jdk.as_ref()).unwrap_or(&p.jdk),
            "workDir":local.working_directory.as_ref().unwrap_or(&r.working_directory),
            "shortenCommandLine":r.shorten_command_line,"springProfile":r.spring_profile,"vmOptions":r.vm_options,"args":r.arguments,
            "buildLogEncoding":r.build_log_encoding,"runLogEncoding":r.run_log_encoding,
            "buildEnv":build,"runEnv":run
        })).map_err(|_|"无法读取项目配置")?;
        let config = idea::manual::apply_with_refs(root, draft, None, &mut missing_build)
            .map_err(|err| format!("{file} {err}"))?;
        let mut s = Snapshot {
            id: old.map(|s| s.id.clone()).unwrap_or_else(new_revision),
            root: root.into(),
            config,
            port,
            debug_port: local.debug_port,
            debug_spring_profile: r.debug_spring_profile,
            missing_build,
            missing_run,
            revision: new_revision(),
        };
        if let Some(old) = old {
            s.revision = old.revision.clone();
            if **old == s {
                result.push((*old).clone());
                continue;
            }
            s.revision = new_revision();
        }
        result.push(Arc::new(s));
    }
    Ok(result)
}
fn file_name(files: &Files, name: &str) -> String {
    let stem: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .take(60)
        .collect();
    let path = format!("run/{stem}.json");
    if stem.starts_with('.')
        || matches!(
            stem.to_ascii_uppercase().split('.').next(),
            Some("CON" | "PRN" | "AUX" | "NUL")
        )
        || stem.to_ascii_uppercase().starts_with("COM")
            && stem[3..].starts_with(|c: char| c.is_ascii_digit())
        || stem.to_ascii_uppercase().starts_with("LPT")
        || files
            .keys()
            .any(|k| k.to_lowercase() == path.to_lowercase())
    {
        format!("run/{}.json", new_revision())
    } else {
        path
    }
}

pub(super) fn shared_port(files: &Files, name: &str) -> Result<Option<u16>, String> {
    for (key, data) in files.iter().filter(|(key, _)| key.starts_with("run/")) {
        let run: Run = decode(key, data)?;
        if run.name == name {
            return Ok(run.port);
        }
    }
    Ok(None)
}

// Only change the selected run. Project defaults and other hand-edited files
// stay byte-for-byte intact.
pub(super) fn update(
    files: &mut Files,
    old: Option<&Snapshot>,
    new: Option<&Snapshot>,
) -> Result<(), String> {
    let mut local = local(files)?;
    let mut existing = None;
    if let Some(old) = old {
        for (path, data) in files.iter().filter(|(k, _)| k.starts_with("run/")) {
            let r: Run = decode(path, data)?;
            if r.name == old.config.name {
                existing = Some((path.clone(), r));
                break;
            }
        }
        if let Some((path, _)) = &existing {
            files.remove(path);
        }
    }
    if let Some(s) = new {
        let c = &s.config;
        let mut own = old
            .and_then(|o| local.runs.remove(&o.config.name))
            .unwrap_or_default();
        let settings = relative(&s.root, &c.settings);
        own.settings = settings.is_none().then(|| c.settings.clone());
        let settings = settings.unwrap_or_default();
        if !files.contains_key(PROJECT) {
            put(
                files,
                PROJECT,
                &Project {
                    version: 1,
                    kind: "maven".into(),
                    jdk: c.jdk.clone(),
                    maven: Maven {
                        profile: c.profile.clone(),
                        settings: settings.clone(),
                        env: refs(&c.build_env, &s.missing_build),
                    },
                },
            )?;
        }
        let p = project(files)?;
        let path = existing
            .as_ref()
            .filter(|(_, r)| r.name == c.name)
            .map(|(path, _)| path.clone())
            .unwrap_or_else(|| file_name(files, &c.name));
        let shared_port = existing.as_ref().and_then(|(_, r)| r.port);
        own.debug_port = s.debug_port;
        own.port = s.port.filter(|v| Some(*v) != shared_port);
        let work = relative(&s.root, &c.work_dir).ok_or("工作目录必须位于项目中")?;
        let build = refs(&c.build_env, &s.missing_build);
        let mut run = Run {
            version: 1,
            name: c.name.clone(),
            module: c.module.clone(),
            main_class: c.main_class.clone(),
            working_directory: work,
            spring_profile: c.spring_profile.clone(),
            port: shared_port,
            debug_spring_profile: s.debug_spring_profile.clone(),
            shorten_command_line: c.shorten_command_line,
            build_log_encoding: c.build_log_encoding,
            run_log_encoding: c.run_log_encoding,
            vm_options: c.vm_options.clone(),
            arguments: c.args.clone(),
            env: refs(&c.run_env, &s.missing_run),
            jdk: (c.jdk != p.jdk).then(|| c.jdk.clone()),
            profile: (c.profile != p.maven.profile).then(|| c.profile.clone()),
            settings: (settings != p.maven.settings).then_some(settings),
            build_env: (build != p.maven.env).then_some(build),
        };
        if own.jdk.is_some() {
            own.jdk = Some(c.jdk.clone());
            run.jdk = existing.as_ref().and_then(|(_, r)| r.jdk.clone());
        }
        if own.working_directory.is_some() {
            own.working_directory = Some(c.work_dir.clone());
            run.working_directory = existing
                .as_ref()
                .map(|(_, r)| r.working_directory.clone())
                .unwrap_or_default();
        }
        local.runs.insert(c.name.clone(), own);
        put(files, &path, &run)?;
    } else if let Some(old) = old {
        local.runs.remove(&old.config.name);
    }
    put(files, LOCAL, &local)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn log_encodings_round_trip_and_default_for_legacy_configs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::write(
            root.join("pom.xml"),
            "<project><artifactId>demo</artifactId></project>",
        )
        .unwrap();
        let mut files = Files::new();
        put(&mut files, PROJECT, &json!({"version":1,"type":"maven"})).unwrap();
        let path = "run/Example.json";
        let mut run = json!({"version":1,"name":"Example","module":".","mainClass":"test.Main"});
        put(&mut files, path, &run).unwrap();
        let legacy = parse(&root, &files, &[]).unwrap();
        let view = profile(&root, &legacy[0].config);
        assert_eq!(view["buildLogEncoding"], "auto");
        assert_eq!(view["runLogEncoding"], "auto");

        run["buildLogEncoding"] = json!("gb18030");
        run["runLogEncoding"] = json!("utf-8");
        put(&mut files, path, &run).unwrap();
        let loaded = parse(&root, &files, &legacy).unwrap();
        update(&mut files, Some(&legacy[0]), Some(&loaded[0])).unwrap();
        let saved = parse(&root, &files, &loaded).unwrap();
        let view = profile(&root, &saved[0].config);
        assert_eq!(view["buildLogEncoding"], "gb18030");
        assert_eq!(view["runLogEncoding"], "utf-8");
        run["runLogEncoding"] = json!("unknown");
        put(&mut files, path, &run).unwrap();
        assert!(parse(&root, &files, &saved).is_err());
    }

    #[tokio::test]
    async fn clone_needs_its_own_secrets_and_uses_shared_port() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let copy = root.join("clone");
        fs::create_dir(&copy).unwrap();
        for path in [&root, &copy] {
            fs::write(
                path.join("pom.xml"),
                "<project><artifactId>demo</artifactId></project>",
            )
            .unwrap();
        }
        let draft=serde_json::from_value(json!({"name":"Example","mainClass":"test.Main","jdk":"17","profile":"","springProfile":"dev","settings":"","module":".","workDir":"","buildEnv":{"JOOQ_URL":"private-build"},"runEnv":{"API_TOKEN":"private-run"}})).unwrap();
        let config = idea::manual::apply(&root, draft, None).unwrap();
        let s = Arc::new(Snapshot {
            config,
            root: root.clone(),
            id: new_revision(),
            revision: new_revision(),
            port: Some(9012),
            debug_port: Some(9013),
            debug_spring_profile: "debug".into(),
            missing_build: vec![],
            missing_run: vec![],
        });
        let mut files = Files::new();
        update(&mut files, None, Some(&s)).unwrap();
        for bytes in files.values() {
            let text = std::str::from_utf8(bytes).unwrap();
            assert!(!text.contains("private-") && !text.contains(root.to_str().unwrap()));
        }
        let mut run: Run = decode("run/Example.json", &files["run/Example.json"]).unwrap();
        run.port = Some(8080);
        put(&mut files, "run/Example.json", &run).unwrap();
        assert_eq!(
            parse(&root, &files, std::slice::from_ref(&s)).unwrap()[0].port,
            Some(9012)
        );
        let loaded = parse(&root, &files, std::slice::from_ref(&s)).unwrap();
        let mut entry = Entry::new((*loaded[0]).clone());
        let debug = entry.launch_snapshot(true);
        assert_eq!(debug.port, Some(9013));
        assert_eq!(debug.config.spring_profile, "debug");
        assert_eq!(entry.launch_snapshot(false).config.spring_profile, "dev");
        let plain = Arc::make_mut(&mut entry.snapshot);
        plain.debug_port = None;
        plain.debug_spring_profile.clear();
        assert_eq!(entry.launch_snapshot(true).port, Some(9012));
        assert_eq!(entry.launch_snapshot(true).config.spring_profile, "dev");
        files.remove(LOCAL);
        files::write(&copy, &Files::new(), &files).unwrap();
        let m = Manager {
            desktop: true,
            key: Key::new([2; 32]),
            file: root.join("test.enc"),
            projects: Mutex::new(Some(Projects {
                roots: BTreeSet::from([copy.clone()]),
                ..Default::default()
            })),
        };
        let list = m.list(false).await.unwrap();
        let view = &list["projects"][0];
        assert_eq!(view["port"], 8080);
        assert_eq!(view["missingBuild"], json!(["JOOQ_URL"]));
        assert_eq!(view["missingRun"], json!(["API_TOKEN"]));
        let id = view["id"].as_str().unwrap().to_owned();
        // Rebuilding from the vault must not silently lose unresolved references.
        let incomplete = parse(&copy, &files, &[]).unwrap();
        let mut rebuilt = Files::new();
        update(&mut rebuilt, None, Some(&incomplete[0])).unwrap();
        let recovered = parse(&copy, &rebuilt, &incomplete).unwrap();
        assert_eq!(recovered[0].missing_run, ["API_TOKEN"]);
        assert_eq!(recovered[0].missing_build, ["JOOQ_URL"]);
        assert!(m
            .execute(
                "start",
                Input {
                    id: id.clone(),
                    ..Default::default()
                }
            )
            .await
            .unwrap_err()
            .contains("缺失"));
        let edit = || {
            serde_json::from_value(json!({"id":id,"root":copy,"revision":view["revision"],"config":{"name":"Example","mainClass":"test.Main","jdk":"17","profile":"","springProfile":"dev","settings":"","module":".","workDir":"","buildEnv":{"JOOQ_URL":"replacement-build"},"runEnv":{"API_TOKEN":"replacement-run"}}})).unwrap()
        };
        let path = copy.join(".super-toolbox/run/Example.json");
        fs::write(&path, b"{").unwrap();
        assert!(m.execute("saveConfig", edit()).await.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{");
        assert_eq!(
            m.list(true).await.unwrap()["warnings"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        fs::write(&path, &files["run/Example.json"]).unwrap();
        m.list(true).await.unwrap();
        let edited = m.execute("saveConfig", edit()).await.unwrap();
        assert_eq!(edited["missingRun"], json!([]));
        assert!(!fs::read_to_string(path).unwrap().contains("replacement-"));
        assert!(!edited.to_string().contains("replacement-"));
    }
}
