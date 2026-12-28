use super::*;
use registry::MARKER;

const GIT_PROXY: &str = "#!/bin/sh\nexec git \"$@\"\n";
fn executable(path: &Path, contents: &str) {
    fs::write(path, contents).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
}

pub(super) fn fixture() -> (tempfile::TempDir, Store, Registry) {
    let temp = tempfile::tempdir().unwrap();
    let base = scan::normalize(temp.path());
    let store = Store {
        file: base.join("java-environment.v1.enc"),
        key: Key::new([42; 32]),
        runtime: Arc::default(),
    };
    // A legacy registry with per-kind directories but no unified preference.
    let mut value = json!({
        "dirs":{"jdk":base.join("legacy-jdks"),"maven":base.join("legacy-mavens")},
        "tools":[],"roots":[],"excluded":[],"defaults":{"jdk":"java"},
        "profiles":{"demo":"java"},"maven_profiles":{"demo":"maven"}
    });
    for (id, kind, inner) in [
        ("java", "jdk", "Contents/Home"),
        ("maven", "maven", ""),
        ("manual", "jdk", ""),
        ("orphaned", "maven", ""),
    ] {
        let directory = base.join(id);
        let home = directory.join(inner);
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::write(home.join("bin/tool"), id).unwrap();
        let programs = match (kind, cfg!(windows)) {
            ("jdk", true) => vec!["java.exe", "javac.exe"],
            ("jdk", false) => vec!["java", "javac"],
            (_, true) => vec!["mvn.cmd"],
            _ => vec!["mvn"],
        };
        for program in programs {
            executable(&home.join("bin").join(program), "");
        }
        fs::write(directory.join(MARKER), id).unwrap();
        let marker = match id {
            "orphaned" => Some("wrong"),
            "manual" => None,
            _ => Some(id),
        };
        value["tools"].as_array_mut().unwrap().push(json!({
            "id":id,"kind":kind,"home":home,"directory":directory,
            "source":"fixture","ownership":marker,"aliases":[]
        }));
    }
    let mut registry: Registry = serde_json::from_value(value).unwrap();
    let git_dir = base.join("git");
    fs::create_dir_all(git_dir.join("bin")).unwrap();
    fs::write(git_dir.join(MARKER), "git").unwrap();
    executable(&git_dir.join("bin/git"), GIT_PROXY);
    fs::hard_link(git_dir.join("bin/git"), git_dir.join("bin/git-add")).unwrap();
    registry.git.installs.push(git::Install {
        directory: git_dir,
        executable: "bin/git".into(),
        id: "git".into(),
        ownership: "git".into(),
    });
    store.save(&registry).unwrap();
    (temp, store, registry)
}

fn access() -> Access {
    Access {
        owner: "root".into(),
        manage: true,
    }
}

#[test]
fn old_preferences_are_scan_only_and_preview_includes_only_owned_entries() {
    let (temp, store, reg) = fixture();
    let base = scan::normalize(temp.path());
    for (dir, name) in [
        (reg.dir(Kind::Jdk), ".jdks"),
        (reg.dir(Kind::Maven), ".mavens"),
        (reg.git_dir(), ".gits"),
    ] {
        assert_eq!(dir.unwrap(), default_root().unwrap().join(name));
    }
    let root = target(base.to_str().unwrap()).unwrap();
    assert_eq!(target(root.to_str().unwrap()).unwrap(), root);
    assert!(!root.exists());
    let plan = store.load().unwrap().plan(root.clone()).unwrap();
    assert_eq!(plan.items.len(), 3);
    assert_eq!(plan.items[0].bytes, 8);
    assert_eq!(plan.items[2].bytes, 3 + GIT_PROXY.len() as u64);
    assert_eq!(plan.items[2].destination, root.join(".gits/git"));
    assert!(!plan.view(None).unwrap()["items"][0]
        .to_string()
        .contains("marker"));
    assert!(target("relative").is_err());
    assert!(target(base.join("../another").to_str().unwrap()).is_err());
    assert!(reg.plan(base.join("java").join(NAME)).is_err());
    fs::create_dir_all(&plan.items[1].destination).unwrap();
    assert!(reg.check_conflicts(&plan.items).is_err());
    let program = if cfg!(windows) { "javac.exe" } else { "javac" };
    fs::remove_file(reg.tools[0].home.join("bin").join(program)).unwrap();
    assert!(reg
        .check_conflicts(&plan.items)
        .unwrap_err()
        .contains("javac"));
    fs::write(base.join("java").join(MARKER), "changed").unwrap();
    assert_ne!(plan.revision, reg.plan(root).unwrap().revision);
    assert!(store
        .mutate(
            Request {
                action: "settings".into(),
                ..Default::default()
            },
            &access(),
            None
        )
        .is_err());
}

#[cfg(unix)]
#[test]
fn links_are_never_followed_and_interrupted_copy_is_cancellable() {
    use std::os::unix::fs::symlink;
    let (temp, _, reg) = fixture();
    let base = scan::normalize(temp.path());
    let root = base.join(NAME);
    fs::create_dir(&root).unwrap();
    symlink(base.join("manual"), root.join(".jdks")).unwrap();
    assert!(target(base.to_str().unwrap()).is_err());
    assert!(prepare_directory(&root.join(".jdks")).is_err());
    symlink(base.join("manual"), base.join("java/external")).unwrap();
    let plan = reg.plan(root).unwrap();
    let first = &plan.items[0];
    assert_eq!(first.bytes, 0);
    assert!(first.issue.is_some());
    let stage = base.join("stage");
    fs::create_dir(&stage).unwrap();
    assert!(files::copy(first, &stage, |_| Ok(())).is_err());
    assert!(!stage.join("external").exists());
    assert!(files::copy(&plan.items[1], &stage, |_| Err("cancelled".into())).is_err());
    assert!(base.join("manual/bin/tool").exists());
}

#[tokio::test]
async fn ai_recreates_missing_directory_only_when_installing() {
    let (temp, store, mut registry) = fixture();
    registry.storage_root = Some(scan::normalize(temp.path()).join(NAME));
    store.save(&registry).unwrap();
    let first = store.ai_storage().unwrap();
    first.prepare().await.unwrap();
    let previous = temp.path().join("previous");
    fs::rename(&first.root, &previous).unwrap();
    let second = store.ai_storage().unwrap();
    assert!(!second.root.exists());
    second.prepare().await.unwrap();
    assert_ne!(
        fs::read(second.root.join(MARKER)).unwrap(),
        fs::read(previous.join(MARKER)).unwrap()
    );
}

#[tokio::test]
async fn ai_never_claims_foreign_directories_or_reuses_replaced_markers() {
    let (temp, store, mut registry) = fixture();
    let base = scan::normalize(temp.path());
    registry.storage_root = Some(base.join(NAME));
    store.save(&registry).unwrap();
    let ai = store.ai_storage().unwrap();
    fs::create_dir_all(&ai.root).unwrap();
    let foreign = ai.root.join("foreign");
    fs::write(&foreign, "keep").unwrap();
    assert!(ai.prepare().await.is_err());
    assert!(store.ai_storage().is_err());
    assert_eq!(fs::read_to_string(&foreign).unwrap(), "keep");
    assert!(store.load().unwrap().ai.is_none());
    drop(ai);

    registry.storage_root = Some(base.join("clean").join(NAME));
    store.save(&registry).unwrap();
    let ai = store.ai_storage().unwrap();
    ai.prepare().await.unwrap();
    ai.prepare().await.unwrap();
    fs::write(ai.root.join(MARKER), "replaced").unwrap();
    assert!(ai.prepare().await.is_err());
    assert!(store.ai_storage().is_err());
    let plan = store
        .load()
        .unwrap()
        .plan(base.join("new").join(NAME))
        .unwrap();
    assert!(!plan.items.iter().any(|item| item.kind == "ai"));
}

#[tokio::test]
async fn preference_and_migration_preserve_bindings_and_reject_stale_or_busy_saves() {
    let (temp, store, _) = fixture();
    let base = scan::normalize(temp.path());
    let destination = base.join(NAME);
    #[cfg(windows)]
    {
        // The shell proxy is Unix-specific. Test Java and Maven on Windows.
        let mut registry = store.load().unwrap();
        registry.git.installs.clear();
        store.save(&registry).unwrap();
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(base.join("manual"), base.join("java/external")).unwrap();
    let mut reg = store.load().unwrap();
    reg.storage_root = Some(base.join("old").join(NAME));
    store.save(&reg).unwrap();
    let ai = store.ai_storage().unwrap();
    let old_ai = ai.root.clone();
    assert!(!old_ai.exists());
    ai.prepare().await.unwrap();
    for subdir in ["models", "runtimes"] {
        fs::create_dir(old_ai.join(subdir)).unwrap();
        fs::write(old_ai.join(subdir).join("test"), subdir).unwrap();
    }
    let projects = Projects::default();
    let access = access();
    let save = |revision: String, migrate| Request {
        action: "saveStorage".into(),
        revision,
        path: base.display().to_string(),
        migrate: Some(migrate),
        ..Default::default()
    };
    let preview = store
        .storage(
            Request {
                action: "previewStorage".into(),
                path: base.display().to_string(),
                ..Default::default()
            },
            &access,
            &projects,
        )
        .await
        .unwrap();
    let initial = preview["revision"].as_str().unwrap();
    assert!(store
        .storage(save(initial.into(), true), &access, &projects)
        .await
        .unwrap_err()
        .contains("AI"));
    drop(ai);
    assert_eq!(
        store
            .storage(save("stale".into(), false), &access, &projects)
            .await
            .unwrap_err(),
        CHANGED
    );

    let reader = git::GATE.read().await;
    assert!(store
        .storage(save(initial.into(), false), &access, &projects)
        .await
        .is_err());
    drop(reader);
    store.begin_job("download", None, &access).unwrap();
    assert!(store
        .storage(save(initial.into(), false), &access, &projects)
        .await
        .is_err());
    store.finish_job(Ok("done".into()));
    let changed = store
        .storage(save(initial.into(), false), &access, &projects)
        .await
        .unwrap();
    assert_eq!(changed["root"], json!(destination));
    assert_eq!(
        changed["items"].as_array().unwrap().len(),
        if cfg!(windows) { 3 } else { 4 }
    );
    assert_eq!(store.ai_storage().unwrap().root, old_ai);
    assert!(base.join("java").exists());
    #[cfg(unix)]
    let changed = {
        assert!(changed["items"][0]["issue"].is_string());
        let revision = changed["revision"].as_str().unwrap();
        assert!(store
            .storage(save(revision.into(), true), &access, &projects)
            .await
            .unwrap_err()
            .contains("链接"));
        fs::remove_file(base.join("java/external")).unwrap();
        store
            .storage(
                Request {
                    action: "storage".into(),
                    ..Default::default()
                },
                &access,
                &projects,
            )
            .await
            .unwrap()
    };
    assert!(store
        .storage(save(initial.into(), true), &access, &projects)
        .await
        .is_err());
    let start = store
        .storage(
            save(changed["revision"].as_str().unwrap().into(), true),
            &access,
            &projects,
        )
        .await
        .unwrap();
    assert_eq!(start["job"]["kind"], "storage");
    assert!(store.ensure_idle_storage().is_err());
    assert!(store.begin_job("scan", None, &access).is_err());
    assert!(store
        .cancel(start["job"]["id"].as_str().unwrap(), &access, false)
        .is_err());
    let state = tokio::time::timeout(std::time::Duration::from_secs(60), async {
        loop {
            let state = store
                .storage(
                    Request {
                        action: "storage".into(),
                        ..Default::default()
                    },
                    &access,
                    &projects,
                )
                .await
                .unwrap();
            if state["job"]["status"] != "running" {
                break state;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(state["job"]["status"], "success", "{state}");
    assert_eq!(state["job"]["done"], state["job"]["total"]);
    assert_eq!(state["items"], json!([]));
    let reg = store.load().unwrap();
    assert_eq!(
        reg.tools[0].home,
        destination.join(".jdks/java/Contents/Home")
    );
    #[cfg(unix)]
    {
        assert_eq!(reg.git.installs[0].directory, destination.join(".gits/git"));
        assert_eq!(
            files::measure(&reg.git.installs[0].directory).unwrap(),
            3 + GIT_PROXY.len() as u64
        );
        assert!(!base.join("git").exists());
    }
    let ai = store.ai_storage().unwrap();
    assert_eq!(ai.root, destination.join(".ai"));
    assert!(!old_ai.exists());
    for subdir in ["models", "runtimes"] {
        assert_eq!(
            fs::read_to_string(ai.root.join(subdir).join("test")).unwrap(),
            subdir
        );
    }
    let saved = json!(reg);
    assert_eq!(saved["defaults"]["jdk"], "java");
    assert_eq!(saved["profiles"]["demo"], "java");
    assert_eq!(saved["maven_profiles"]["demo"], "maven");
    assert_eq!(saved["dirs"]["jdk"], json!(base.join("legacy-jdks")));
    assert!(base.join("manual").is_dir() && base.join("orphaned").is_dir());
    for name in ["java", "maven"] {
        assert!(!base.join(name).exists(), "{state}");
    }
    assert!(store.pending().unwrap().is_none());
}
