use super::*;

impl Projects {
    pub(super) fn checked_root(&self, root: &Path) -> Result<(), String> {
        if !self.roots.contains(root) || root.canonicalize().ok().as_deref() != Some(root) {
            return Err("请选择已授权的项目根目录".into());
        }
        Ok(())
    }

    fn source(&self, root: &Path, id: &str, revision: &str) -> Result<Arc<Snapshot>, String> {
        let entry = self
            .entries
            .get(id)
            .filter(|e| e.snapshot.root == root && e.snapshot.revision == revision)
            .ok_or("配置已发生变化，请刷新后重试")?;
        Ok(entry.snapshot.clone())
    }

    fn import_target(
        &self,
        root: &Path,
        id: &str,
        revision: &str,
    ) -> Result<Arc<Snapshot>, String> {
        let snapshot = self.source(root, id, revision)?;
        if self.entries[id].active() {
            return Err("请先停止项目再修改配置".into());
        }
        Ok(snapshot)
    }

    fn named(&self, root: &Path, name: &str) -> Option<&Snapshot> {
        self.entries
            .values()
            .map(|e| e.snapshot.as_ref())
            .find(|s| s.root == root && s.config.name == name)
    }
}

impl Manager {
    pub(super) async fn list(&self, reload: bool) -> Result<Value, String> {
        self.scoped_list(reload, None, false, None).await
    }
    pub(super) async fn scoped_list(
        &self,
        reload: bool,
        grant: Option<crate::accounts::runner::Grant>,
        read_only_key: bool,
        owner: Option<&str>,
    ) -> Result<Value, String> {
        let read_only = read_only_key || grant == Some(crate::accounts::runner::Grant::Query);
        self.sync_projects(reload, read_only, None, owner).await?;
        let guard = self.projects.lock().await;
        let p = guard.as_ref().unwrap();
        let roots = p
            .roots
            .iter()
            .filter(|r| owner.is_none_or(|id| p.trust.visible(id, r)))
            .cloned()
            .collect::<BTreeSet<_>>();
        let mut projects = p
            .entries
            .values()
            .filter(|e| roots.contains(&e.snapshot.root))
            .collect::<Vec<_>>();
        projects.sort_by_key(|e| (&e.snapshot.root, &e.snapshot.config.name));
        let projects = projects.into_iter().map(Entry::view).collect::<Vec<_>>();
        let warnings = p
            .warnings
            .iter()
            .filter(|(r, _)| roots.contains(*r))
            .map(|(r, err)| format!("{} 配置加载失败，{}。请修复后刷新。", r.display(), err))
            .collect::<Vec<_>>();
        let mut result =
            json!({"projects":projects,"roots":roots,"desktop":self.desktop,"warnings":warnings});
        if grant.is_none() && !read_only_key {
            result["issues"] = Value::Array(p.warnings.iter()
                .filter(|(root, _)| roots.contains(*root))
                .map(|(root, message)| json!({"root":root, "message":message, "canRestore":message == sync::MISSING}))
                .collect());
        }
        if let Some(level) = grant {
            result["grant"] = json!(level);
        }
        Ok(result)
    }

    pub(super) async fn configure(&self, action: &str, input: Input) -> Result<Value, String> {
        let root = input.root;
        let permit = if action == "editValues" {
            None
        } else {
            Some(
                discovery::SCANS
                    .acquire()
                    .await
                    .expect("scan pool stays open"),
            )
        };
        let guard = self.projects.lock().await;
        let p = guard.as_ref().unwrap();
        p.checked_root(&root)?;
        if action == "editValues" {
            // Keep values out of polling, preview and log responses.
            let snapshot = p.source(&root, &input.id, &input.revision)?;
            let c = &snapshot.config;
            return Ok(json!({"buildEnv":c.build_env,"runEnv":c.run_env,
                "vmOptions":c.vm_options,"args":c.args}));
        }
        let revision = p.trust.revision.clone();
        let editing = action == "saveConfig" && !input.id.is_empty();
        let copying = action == "saveConfig" && !input.copy_from.is_empty();
        if copying && (editing || input.overwrite) {
            return Err("复制必须创建独立配置".into());
        }
        let old = if copying {
            Some(p.source(&root, &input.copy_from, &input.revision)?)
        } else if editing {
            Some(p.source(&root, &input.id, &input.revision)?)
        } else {
            None
        };
        drop(guard);
        enum Output {
            View(Value),
            Save(idea::Config),
        }
        let path = root.clone();
        let operation = action.to_owned();
        let result = tokio::task::spawn_blocking(move || -> Result<Output, String> {
            let _permit = permit;
            match operation.as_str() {
                "discover" => Ok(Output::View(idea::manual::discover(
                    &path,
                    input.profile.as_deref(),
                    input.module.as_deref(),
                )?)),
                "saveConfig" => Ok(Output::Save(idea::manual::apply(
                    &path,
                    input.config.ok_or("请填写运行配置")?,
                    old.as_ref().map(|s| &s.config),
                )?)),
                "preview" => Ok(Output::View(Value::Array(
                    idea::read(&path)?
                        .iter()
                        .map(|c| profile(&path, c))
                        .collect(),
                ))),
                _ => Ok(Output::Save(
                    idea::read(&path)?
                        .into_iter()
                        .find(|c| c.name == input.name)
                        .ok_or("启动配置不存在，请重新选择")?,
                )),
            }
        })
        .await
        .map_err(|_| "读取运行配置失败")??;
        let mut guard = self.projects.lock().await;
        let p = guard.as_mut().unwrap();
        if revision != p.trust.revision {
            return Err("目录授权已变化，请重新选择项目".into());
        }
        p.checked_root(&root)?;
        let config = match result {
            Output::View(value) => return Ok(value),
            Output::Save(c) => c,
        };
        validate_debug(input.debug_port, input.debug_spring_profile.trim())?;
        if input.port == Some(0) {
            return Err("端口无效".into());
        }
        let existing = p.named(&root, &config.name);
        let id = if copying {
            p.source(&root, &input.copy_from, &input.revision)?;
            if existing.is_some() {
                return Err("该项目已有同名配置，请修改副本名称".into());
            }
            new_revision()
        } else if editing {
            p.source(&root, &input.id, &input.revision)?;
            if existing.is_some_and(|s| s.id != input.id) {
                return Err("该项目已有同名配置".into());
            }
            input.id
        } else if let Some(s) = existing {
            if action != "import" || !input.overwrite {
                return Err("该项目已有同名配置，请修改名称或确认覆盖".into());
            }
            p.import_target(&root, &s.id, &input.revision)?.id.clone()
        } else {
            if !input.revision.is_empty() || input.overwrite {
                return Err("配置已变化，请刷新后重试".into());
            }
            new_revision()
        };
        let mut port = input.port;
        if port.is_none() {
            if let (Some(files), Some(old)) = (p.disk.get(&root), p.entries.get(&id)) {
                port = portable::shared_port(files, &old.snapshot.config.name)?;
            }
        }
        let snapshot = Snapshot {
            missing_build: vec![],
            missing_run: vec![],
            id: id.clone(),
            revision: new_revision(),
            root: root.clone(),
            config,
            port,
            debug_port: input.debug_port,
            debug_spring_profile: input.debug_spring_profile.trim().into(),
        };
        self.commit_config(p, &root, &id, Some(&snapshot))?;
        if action == "import" {
            p.warnings.remove(&root);
        }
        if editing {
            // The revision was checked again under the same lock as commit.
            // Replace only the saved snapshot. Both process handles stay live.
            let entry = p.entries.get_mut(&id).expect("validated edit target");
            entry.snapshot = Arc::new(snapshot);
            return Ok(entry.view());
        }
        let entry = Entry::new(snapshot);
        let result = entry.view();
        p.entries.insert(id, entry);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[tokio::test]
    async fn copy_is_independent_and_cannot_overwrite_or_use_stale_source() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::write(
            root.join("pom.xml"),
            "<project><artifactId>demo</artifactId></project>",
        )
        .unwrap();
        let manager = Manager {
            desktop: true,
            key: Key::new([5; 32]),
            file: root.join("runner.enc"),
            projects: Mutex::new(None),
        };
        manager.execute("list", Input::default()).await.unwrap();
        manager
            .projects
            .lock()
            .await
            .as_mut()
            .unwrap()
            .roots
            .insert(root.clone());
        let mut body = json!({"root":root,"port":8091,"config":{"name":"demo","module":".","mainClass":"demo.Main","settings":"","workDir":"","jdk":"","profile":"","springProfile":"dev","buildEnv":{"TOKEN":"private-build"},"runEnv":{"DEMO":"first"},"args":["--a=b"],"vmOptions":["-Xmx512m"],"shortenCommandLine":"manifest"}});
        let input = |v: &Value| serde_json::from_value(v.clone()).unwrap();
        let original = manager.execute("saveConfig", input(&body)).await.unwrap();
        body["copyFrom"] = original["id"].clone();
        body["revision"] = original["revision"].clone();
        assert!(manager.execute("saveConfig", input(&body)).await.is_err());
        body["config"]["name"] = json!("second");
        body["config"]["buildEnv"]["TOKEN"] = Value::Null;
        body["config"]["runEnv"]["DEMO"] = json!("second");
        body["port"] = json!(8092);
        let mut stale = body.clone();
        stale["revision"] = json!("old");
        assert!(manager.execute("saveConfig", input(&stale)).await.is_err());
        let copy = manager.execute("saveConfig", input(&body)).await.unwrap();
        assert_ne!(copy["id"], original["id"]);
        assert_eq!(copy["port"], 8092);
        assert!(!copy.to_string().contains("private-build"));
        let values = |p: &Value| input(&json!({"id":p["id"],"revision":p["revision"],"root":root}));
        let copied = manager.execute("editValues", values(&copy)).await.unwrap();
        assert_eq!(copied["buildEnv"]["TOKEN"], "private-build");
        assert_eq!(copied["runEnv"]["DEMO"], "second");
        assert_eq!(
            manager
                .execute("editValues", values(&original))
                .await
                .unwrap()["runEnv"]["DEMO"],
            "first"
        );
        let files = files::read(&root).unwrap();
        assert!(files
            .values()
            .all(|bytes| !String::from_utf8_lossy(bytes).contains("private-build")));
    }

    #[tokio::test]
    async fn upgrade_and_convert_once_preserving_edits_deletions_and_secrets() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let manager = Manager {
            desktop: true,
            key: Key::new([5; 32]),
            file: root.join("runner.enc"),
            projects: Mutex::new(None),
        };
        fs::write(
            root.join("pom.xml"),
            "<project><artifactId>demo</artifactId></project>",
        )
        .unwrap();
        let xml = |name: &str| {
            format!(
                r#"<project><component name="RunManager"><configuration type="Application" name="{name}"><option name="MAIN_CLASS_NAME" value="example.Main"/><envs><env name="TOKEN" value="private-marker"/></envs></configuration></component></project>"#
            )
        };
        fs::create_dir(root.join(".idea")).unwrap();
        fs::create_dir(root.join(".run")).unwrap();
        let workspace = root.join(".idea/workspace.xml");
        let shared = root.join(".run/other.run.xml");
        fs::write(&workspace, xml("old")).unwrap();
        fs::write(&shared, xml("shared")).unwrap();
        let mut c = idea::read(&root).unwrap().remove(0);
        c.run_env.insert("TOKEN".into(), "old-secret".into());
        let mut legacy = json!({"id":"A","root":root,"config":c,"port":8091});
        legacy["config"]
            .as_object_mut()
            .unwrap()
            .remove("spring_profile");
        vault::legacy(&manager.file, &manager.key, &[legacy]).unwrap();
        let list = manager.execute("list", Input::default()).await.unwrap();
        assert_eq!(list["projects"].as_array().unwrap().len(), 2);
        assert_eq!(list["projects"][0]["port"], 8091);
        assert!(!list.to_string().contains("private-marker"));
        let values = || Input {
            root: root.clone(),
            id: "A".into(),
            revision: list["projects"][0]["revision"].as_str().unwrap().into(),
            ..Default::default()
        };
        assert_eq!(
            manager.execute("editValues", values()).await.unwrap()["runEnv"]["TOKEN"],
            "old-secret"
        );
        assert!(manager
            .execute(
                "editValues",
                Input {
                    root: root.join("other"),
                    ..values()
                }
            )
            .await
            .is_err());
        let edit = || {
            serde_json::from_value(json!({"root":root,"id":"A","revision":list["projects"][0]["revision"],"config":{
           "name":"renamed","module":".","mainClass":"example.Main","settings":"","workDir":"","jdk":"","profile":"","springProfile":"dev","buildEnv":{},"runEnv":{"TOKEN":null}
        }})).unwrap()
        };
        manager.execute("saveConfig", edit()).await.unwrap();
        assert!(manager.execute("saveConfig", edit()).await.is_err());
        assert!(manager.execute("editValues", values()).await.is_err());
        manager
            .execute(
                "remove",
                Input {
                    id: list["projects"][1]["id"].as_str().unwrap().into(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(fs::read_to_string(&workspace).unwrap(), xml("old"));
        assert_eq!(fs::read_to_string(&shared).unwrap(), xml("shared"));
        *manager.projects.lock().await = None;
        let list = manager.execute("list", Input::default()).await.unwrap();
        assert_eq!(list["projects"].as_array().unwrap().len(), 1);
        assert_eq!(list["projects"][0]["name"], "renamed");
        assert!(!list.to_string().contains("old-secret"));
        assert_eq!(
            manager.load().unwrap().entries["A"].snapshot.config.run_env["TOKEN"],
            "old-secret"
        );
    }
}
