use super::*;
use files::Files;

pub(super) const MISSING: &str = "当前分支未找到启动配置，已保留上次的配置快照";

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Scan {
    Refresh,
    Rescan,
    Restore,
}

struct Change {
    before: Files,
    after: Files,
    entries: Vec<Arc<Snapshot>>,
}

fn prepare(
    root: &Path,
    old: Vec<Arc<Snapshot>>,
    converted: bool,
    seen: Option<Arc<Files>>,
    scan: Scan,
) -> Result<Option<Change>, String> {
    if !files::exists(root, true)? {
        return Err("项目目录不可用".into());
    }
    let before = files::read(root)?;
    let has_runs = before.keys().any(|key| key.starts_with("run/"));
    if scan == Scan::Restore {
        if old.is_empty() || has_runs {
            return Err("没有可恢复的快照或磁盘配置已出现，请重新扫描".into());
        }
        let mut after = Files::new();
        if let Some(previous) = seen.filter(|f| f.keys().any(|k| k.starts_with("run/"))) {
            after = (*previous).clone();
        } else {
            for s in &old {
                portable::update(&mut after, None, Some(s))?;
            }
        }
        // Never replace project defaults or local overrides left by checkout.
        after.extend(before.clone());
        let entries = portable::parse(root, &after, &old)?;
        return Ok(Some(Change {
            before,
            after,
            entries,
        }));
    }
    if !has_runs && !old.is_empty() && (converted || seen.is_some()) {
        return Err(MISSING.into());
    }
    if scan == Scan::Refresh && seen.as_deref() == Some(&before) {
        return Ok(None);
    }
    let mut after = before.clone();
    let rediscover = scan == Scan::Rescan && !has_runs && old.is_empty();
    let local_only = !has_runs && !before.contains_key("project.json");
    let entries = if local_only || rediscover {
        if !local_only {
            portable::parse(root, &before, &old)?;
        }
        let mut entries = old;
        if (!converted || rediscover)
            && [".idea/workspace.xml", ".run", ".idea/runConfigurations"]
                .iter()
                .any(|f| root.join(f).exists())
        {
            for config in idea::read(root)? {
                if !entries.iter().any(|s| s.config.name == config.name) {
                    entries.push(Arc::new(Snapshot {
                        id: new_revision(),
                        revision: new_revision(),
                        root: root.into(),
                        config,
                        port: None,
                        debug_port: None,
                        debug_spring_profile: String::new(),
                        missing_build: vec![],
                        missing_run: vec![],
                    }));
                }
            }
        }
        for s in &entries {
            portable::update(&mut after, None, Some(s))?;
        }
        if let Some(local) = before.get("local/overrides.json") {
            after.insert("local/overrides.json".into(), local.clone());
        }
        if !entries.is_empty() {
            portable::parse(root, &after, &entries)?
        } else {
            entries
        }
    } else {
        portable::parse(root, &before, &old)?
    };
    Ok(Some(Change {
        before,
        after,
        entries,
    }))
}

impl Projects {
    fn snapshots(&self, root: &Path) -> Vec<Arc<Snapshot>> {
        self.entries
            .values()
            .filter(|e| e.snapshot.root == root)
            .map(|e| e.snapshot.clone())
            .collect()
    }
}
impl Manager {
    // No project files are changed until the trust and snapshot revisions
    // have been rechecked. Polls reuse the last successful load.
    pub(super) async fn sync_projects(
        &self,
        reload: bool,
        read_only: bool,
        target: Option<(&Path, Scan)>,
        owner: Option<&str>,
    ) -> Result<(), String> {
        let guard = self.projects.lock().await;
        let p = guard.as_ref().unwrap();
        let revision = p.trust.revision.clone();
        let scan = target.map_or(Scan::Refresh, |(_, mode)| mode);
        if let Some((root, _)) = target {
            p.checked_root(root)?;
        }
        let roots = p
            .roots
            .iter()
            .filter(|r| owner.is_none_or(|id| p.trust.visible(id, r)))
            .filter(|r| target.is_none_or(|(root, _)| root == r.as_path()))
            .filter(|r| reload || (!p.disk.contains_key(*r) && !p.warnings.contains_key(*r)))
            .cloned()
            .collect::<Vec<_>>();
        drop(guard);
        for root in roots {
            let permit = discovery::SCANS
                .acquire()
                .await
                .expect("scan pool stays open");
            let guard = self.projects.lock().await;
            let p = guard.as_ref().unwrap();
            if p.trust.revision != revision {
                return Err("信任目录已变化，请刷新".into());
            }
            // Another poll may have loaded this root while we waited for a slot.
            if !reload && (p.disk.contains_key(&root) || p.warnings.contains_key(&root)) {
                continue;
            }
            let old = p.snapshots(&root);
            // Query accounts see the existing snapshot, never import IDEA or
            // replace live entries from externally edited project files.
            if read_only && (!old.is_empty() || p.disk.contains_key(&root)) {
                continue;
            }
            let previous = old.clone();
            let seen = p.disk.get(&root).cloned();
            let converted = read_only || p.converted.contains(&root);
            let path = root.clone();
            let observed = seen.clone();
            drop(guard);
            let result = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                prepare(&path, previous, converted, seen, scan)
            })
            .await
            .map_err(|_| "读取项目配置失败")?;
            let mut guard = self.projects.lock().await;
            let p = guard.as_mut().unwrap();
            if p.trust.revision != revision {
                return Err("信任目录已变化，请刷新".into());
            }
            if p.snapshots(&root) != old || p.disk.get(&root) != observed.as_ref() {
                if target.is_some() {
                    return Err("配置已变化，请重新扫描".into());
                }
                continue;
            }
            if read_only {
                // A trusted project may already contain portable configs but
                // have no local vault yet. Load just those in memory. Do not
                // mark it as synchronized: a writer must still validate it.
                if let Ok(Some(change)) = result {
                    for snapshot in change.entries {
                        p.entries
                            .insert(snapshot.id.clone(), Entry::new((*snapshot).clone()));
                    }
                }
                continue;
            }
            let synced = result.and_then(|change| {
                if let Some(change) = change {
                    self.apply_change(p, &root, change)?;
                }
                Ok(())
            });
            if let Err(err) = synced {
                if scan == Scan::Restore {
                    return Err(err);
                }
                p.warnings.insert(root, err.clone());
                if target.is_some() && err != MISSING {
                    return Err(err);
                }
            } else {
                p.warnings.remove(&root);
            }
        }
        Ok(())
    }
    fn apply_change(&self, p: &mut Projects, root: &Path, change: Change) -> Result<(), String> {
        let Change {
            before,
            after,
            entries,
        } = change;
        p.checked_root(&root)?;
        if files::read(&root)? != before {
            return Err("项目配置已变化，请重新扫描".into());
        }
        if p.entries
            .values()
            .any(|e| e.snapshot.root == root && e.active() && !entries.contains(&e.snapshot))
        {
            return Err("请停止相关任务后再刷新配置".into());
        }
        let mut converted = p.converted.clone();
        converted.insert(root.into());
        let snapshots = p
            .entries
            .values()
            .filter(|e| e.snapshot.root != root)
            .map(|e| e.snapshot.as_ref())
            .chain(entries.iter().map(AsRef::as_ref))
            .collect::<Vec<_>>();
        if before != after {
            files::write(root, &before, &after)?;
        }
        if let Err(err) = vault::save(&self.file, &self.key, &snapshots, &converted) {
            if before != after {
                files::write(root, &after, &before)?;
            }
            return Err(err);
        }
        p.converted = converted;
        p.disk.insert(root.into(), Arc::new(after));
        p.entries
            .retain(|_, e| e.snapshot.root != root || entries.contains(&e.snapshot));
        for s in entries {
            p.entries.entry(s.id.clone()).or_insert_with(|| Entry {
                log_revision: new_revision(),
                snapshot: s,
                run: Default::default(),
                debug_run: Default::default(),
            });
        }
        Ok(())
    }
    pub(super) fn commit_config(
        &self,
        p: &mut Projects,
        root: &Path,
        id: &str,
        new: Option<&Snapshot>,
    ) -> Result<(), String> {
        p.checked_root(root)?;
        let before = p.disk.get(root).cloned().unwrap_or_default();
        let mut after = (*before).clone();
        let old = p.entries.get(id).map(|e| e.snapshot.as_ref());
        if old.is_some() && !p.disk.contains_key(root) {
            return Err("请先刷新项目配置".into());
        }
        portable::update(&mut after, old, new)?;
        files::write(root, &before, &after)?;
        let inserted = p.converted.insert(root.into());
        if let Err(err) = self.save(p, id, new) {
            if inserted {
                p.converted.remove(root);
            }
            files::write(root, &after, &before)?;
            return Err(err);
        }
        p.disk.insert(root.into(), Arc::new(after));
        p.warnings.remove(root);
        Ok(())
    }
}
