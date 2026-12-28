// Resolve the current account grant before enforcing operation-specific limits.
// No user-provided account id, project path or mode is authority by itself.
use super::*;
use crate::accounts::{
    runner::{Actor, Grant},
    Service,
};
pub(super) const DENIED: &str = "没有该项目的操作权限";

pub(super) fn query_allowed(action: &str, debug_action: &str) -> bool {
    match action {
        "list" | "reload" | "status" | "logs" | "preview" | "discover" | "editValues" => true,
        "debug" => matches!(
            debug_action,
            "logs"
                | "state"
                | "wait"
                | "breakpoints"
                | "snapshots"
                | "sourceDependency"
                | "sources"
                | "search"
                | "source"
                | "threads"
                | "frames"
                | "variables"
                | "expand"
                | "json"
        ),
        _ => false,
    }
}
fn allowed(g: Grant, action: &str, debug_action: &str) -> bool {
    query_allowed(action, debug_action)
        || (g == Grant::Full
            && match action {
                "debug" => matches!(
                    debug_action,
                    "start"
                        | "stop"
                        | "pause"
                        | "resume"
                        | "step"
                        | "downloadSource"
                        | "hotSwap"
                        | "setBreakpoint"
                        | "clearBreakpoint"
                        | "snapshot"
                        | "evaluate"
                ),
                "cacheAvailable" | "startDebug" | "start" | "stop" | "restart" | "forceStop"
                | "compile" | "clean" | "recompile" | "package" | "packageTest" | "remove"
                | "saveConfig" | "import" => true,
                _ => false,
            })
}

// Interactive root manages storage. Opening a folder on the server desktop stays local.
fn environment_allowed(grant: Option<Grant>, local_admin: bool, action: &str) -> bool {
    match action {
        "list" | "check" | "versions" | "download" | "cancel" => true,
        "scan" | "forgetRoot" | "add" | "default" | "remove" | "delete" | "bind" => {
            grant != Some(Grant::Query)
        }
        "storage" | "previewStorage" | "saveStorage" | "cancelStorage" => grant.is_none(),
        "reveal" => local_admin && grant.is_none(),
        _ => false,
    }
}

fn mcp_environment_allowed(grant: Option<Grant>, action: &str) -> bool {
    // Root MCP keys must also stay within the non-admin project tool set.
    grant != Some(Grant::Query) && environment_allowed(Some(Grant::Full), false, action)
}

fn environment_event(action: &str) -> Option<&'static str> {
    Some(match action {
        "download" => "发起下载",
        "cancel" => "取消任务",
        "scan" => "扫描工具",
        "forgetRoot" => "移除扫描目录",
        "add" => "添加工具",
        "default" => "调整默认工具",
        "remove" => "移除工具记录",
        "delete" => "删除托管安装",
        "bind" => "调整启动配置的运行环境",
        "saveStorage" => "修改扩展依赖目录或迁移依赖",
        "cancelStorage" => "取消依赖迁移",
        _ => return None,
    })
}

fn redact_details(result: &mut Value) {
    let mask = logs::Redactor::default();
    // A password can also be interpolated into a harmless-looking field.
    let mut hidden = zeroize::Zeroizing::new(Vec::<String>::new());
    for key in ["runEnv", "buildEnv"] {
        if let Some(values) = result[key].as_object() {
            for (name, value) in values {
                if let Some(v) = value
                    .as_str()
                    .filter(|v| !v.is_empty() && mask.debug_value(name, v) != *v)
                {
                    hidden.push(v.to_owned());
                }
            }
        }
    }
    for key in ["vmOptions", "args"] {
        let mut next = false;
        for text in result[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if next && !text.is_empty() {
                hidden.push(text.to_owned());
            }
            let (name, value) = text.split_once('=').unwrap_or((text, ""));
            let sensitive = mask.debug_value(name, "plain") != "plain";
            if sensitive && !value.is_empty() {
                hidden.push(value.to_owned());
            }
            next = sensitive && text.starts_with('-') && !text.contains('=');
        }
    }
    let contains_hidden = |text: &str| {
        hidden
            .iter()
            .any(|value| text == value || (value.len() >= 4 && text.contains(value)))
    };
    for key in ["runEnv", "buildEnv"] {
        if let Some(values) = result[key].as_object_mut() {
            for (name, value) in values {
                if value
                    .as_str()
                    .is_none_or(|v| contains_hidden(v) || mask.debug_value(name, v) != v)
                {
                    *value = Value::Null;
                }
            }
        }
    }
    for key in ["vmOptions", "args"] {
        let mut hide_next = false;
        if let Some(args) = result[key].as_array_mut() {
            for arg in args {
                let text = arg.as_str().unwrap_or_default();
                let name = text.split('=').next().unwrap_or_default();
                let sensitive = mask.debug_value(name, "plain") != "plain";
                let hide = hide_next
                    || sensitive
                    || contains_hidden(text)
                    || mask.debug_value("", text) != text;
                hide_next = sensitive && text.starts_with('-') && !text.contains('=');
                if hide {
                    *arg = json!("[已脱敏]");
                }
            }
        }
    }
}
impl Manager {
    pub(super) async fn authorized(
        &self,
        actor: &Actor,
        local_admin: bool,
        action: &str,
        body: Value,
    ) -> Result<Value, String> {
        self.authorize(
            &actor.service,
            &actor.id,
            Some(actor),
            local_admin,
            action,
            body,
        )
        .await
    }
    pub(super) async fn authorized_mcp(
        &self,
        service: &Service,
        owner: &str,
        action: &str,
        body: Value,
    ) -> Result<Value, String> {
        self.authorize(service, owner, None, false, action, body).await
    }
    async fn authorize(
        &self,
        service: &Service,
        owner: &str,
        actor: Option<&Actor>,
        local_admin: bool,
        action: &str,
        body: Value,
    ) -> Result<Value, String> {
        let admin = owner == "root" && actor.is_some();
        if matches!(action, "permissions" | "savePermissions") {
            if !admin {
                return Err(DENIED.into());
            }
            let mut accounts = service.write().await;
            if !actor.is_some_and(|a| accounts.valid_actor(a)) {
                return Err(DENIED.into());
            }
            let target = body["target"].as_str().ok_or("请选择账号")?;
            if action == "savePermissions" {
                let level = |key: &str| -> Result<Option<Grant>, String> {
                    let value = body.get(key).ok_or("请指定项目权限等级")?;
                    serde_json::from_value(value.clone()).map_err(|_| "项目权限等级无效".into())
                };
                accounts.edit_project_grant(target, level("previous")?, level("grant")?)?;
            }
            let grant = if target.is_empty() {
                None
            } else {
                accounts.legacy_project_grant(target)?
            };
            return Ok(json!({"grant":grant,"events":accounts.project_events()?}));
        }
        let accounts = service.read().await;
        if actor.is_some_and(|a| !accounts.valid_actor(a)) {
            return Err(DENIED.into());
        }
        let grant = if owner == "root" {
            None
        } else {
            Some(accounts.project_grant(owner)?.ok_or(DENIED)?)
        };
        let debug_action = body["action"].as_str().unwrap_or("");
        if action == "environment" {
            let permitted = if actor.is_some() {
                environment_allowed(grant, local_admin, debug_action)
            } else {
                mcp_environment_allowed(grant, debug_action)
            };
            if !permitted {
                return Err(DENIED.into());
            }
            let target = environment_event(debug_action);
            let access = environment::Access {
                owner: owner.to_owned(),
                manage: grant != Some(Grant::Query),
            };
            drop(accounts);
            let result = self.environment(body, access).await?;
            if let Some(target) = target {
                if service
                    .read()
                    .await
                    .record_project(owner, action, target)
                    .is_err()
                {
                    eprintln!("写入环境操作记录失败");
                }
            }
            return Ok(result);
        }
        let sidebar = actor.is_some()
            && matches!(
                action,
                "startScan" | "scanStatus" | "stopScan" | "addProjects" | "removeProject"
            );
        if !sidebar && !admin && !allowed(grant.unwrap_or(Grant::Full), action, debug_action) {
            return Err(DENIED.into());
        }
        let mut guard = self.projects.lock().await;
        if guard.is_none() {
            *guard = Some(self.load()?)
        }
        if sidebar {
            let input = serde_json::from_value(body).map_err(|_| "运行参数无效")?;
            return self.sidebar_action(guard.as_mut().unwrap(), owner, action, input);
        }
        let p = guard.as_ref().unwrap();
        if matches!(action, "list" | "reload") {
            drop(guard);
            drop(accounts);
            return self
                .scoped_list(
                    action == "reload",
                    grant,
                    actor.is_none() && body["readOnly"] == true,
                    actor.map(|a| a.id.as_str()),
                )
                .await;
        }
        let is_debug = action == "debug";
        let operation = if is_debug {
            body["action"].as_str().unwrap_or("")
        } else {
            action
        };
        let mut input = if is_debug {
            Input {
                id: body["id"].as_str().unwrap_or_default().into(),
                mode: Some(RunMode::Debug),
                ..Default::default()
            }
        } else {
            serde_json::from_value(body.clone()).map_err(|_| "运行参数无效")?
        };
        let entry = p.entries.get(&input.id);
        let read_only = input.read_only || actor.is_none() || grant == Some(Grant::Query);
        if !admin {
            if action == "editValues" && entry.is_none() {
                return Err(DENIED.into());
            }
            let root = if matches!(
                action,
                "import" | "preview" | "discover" | "saveConfig" | "editValues"
            ) {
                &input.root
            } else {
                &entry.ok_or(DENIED)?.snapshot.root
            };
            for source in [&input.id, &input.copy_from] {
                if !source.is_empty()
                    && !p
                        .entries
                        .get(source)
                        .is_some_and(|e| &e.snapshot.root == root)
                {
                    return Err(DENIED.into());
                }
            }
            p.checked_root(root)?;
            input.log_mode = logs::Mode::Strict;
        }
        let record = matches!(
            operation,
            "start"
                | "startDebug"
                | "stop"
                | "forceStop"
                | "restart"
                | "clean"
                | "compile"
                | "recompile"
                | "package"
                | "packageTest"
                | "remove"
                | "import"
                | "saveConfig"
                | "downloadSource"
                | "hotSwap"
        );
        let target = if record {
            let mode = if is_debug || action == "startDebug" || input.mode == Some(RunMode::Debug) {
                "Debug"
            } else {
                "普通"
            };
            entry
                .map(|e| {
                    format!(
                        "{} · {} · {mode}",
                        e.snapshot.root.display(),
                        e.snapshot.config.name
                    )
                })
                .unwrap_or_else(|| input.root.display().to_string())
        } else {
            String::new()
        };
        let operation = operation.to_owned();
        drop(guard);
        drop(accounts);
        let mut result = if is_debug {
            self.debug_action(body).await?
        } else {
            self.execute(action, input).await?
        };
        if action == "editValues" && read_only {
            redact_details(&mut result);
        } else if !admin && action == "editValues" {
            for key in ["runEnv", "buildEnv"] {
                if let Some(values) = result[key].as_object_mut() {
                    for value in values.values_mut() {
                        *value = Value::Null
                    }
                }
            }
            result["args"] = json!([]);
            result["vmOptions"] = json!([]);
        }
        if record {
            if service
                .read()
                .await
                .record_project(owner, &operation, &target)
                .is_err()
            {
                eprintln!("写入项目操作记录失败");
            }
        }
        Ok(result)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn environment_grants_do_not_confer_server_settings_or_mcp_access() {
        for action in ["list", "versions", "download", "check", "cancel"] {
            assert!(environment_allowed(Some(Grant::Query), false, action));
            assert!(!allowed(Grant::Full, "environment", action));
        }
        for action in [
            "delete",
            "remove",
            "default",
            "add",
            "scan",
            "bind",
            "forgetRoot",
        ] {
            assert!(!environment_allowed(Some(Grant::Query), false, action));
            assert!(environment_allowed(Some(Grant::Full), false, action));
            assert!(environment_allowed(None, false, action));
        }
        for action in [
            "storage",
            "previewStorage",
            "saveStorage",
            "cancelStorage",
            "reveal",
        ] {
            assert!(!environment_allowed(Some(Grant::Full), false, action));
            assert!(!environment_allowed(Some(Grant::Query), true, action));
            assert_eq!(environment_allowed(None, false, action), action != "reveal");
            assert!(environment_allowed(None, true, action));
        }
        assert!(!environment_allowed(None, true, "alias"));
        assert!(!environment_allowed(None, true, "unexpected"));
    }

    #[test]
    fn only_full_project_mcp_can_use_tools_and_never_admin_actions() {
        for action in [
            "list",
            "check",
            "versions",
            "download",
            "cancel",
            "scan",
            "forgetRoot",
            "add",
            "default",
            "remove",
            "delete",
            "bind",
        ] {
            assert!(mcp_environment_allowed(None, action));
            assert!(mcp_environment_allowed(Some(Grant::Full), action));
            assert!(!mcp_environment_allowed(Some(Grant::Query), action));
            assert!(!query_allowed("environment", action));
        }
        for action in [
            "storage",
            "previewStorage",
            "saveStorage",
            "cancelStorage",
            "reveal",
            "saveDirectory",
            "deleteDirectory",
            "savePermissions",
            "unknown",
        ] {
            for grant in [None, Some(Grant::Full), Some(Grant::Query)] {
                assert!(!mcp_environment_allowed(grant, action));
            }
        }
    }

    #[test]
    fn query_is_read_only_and_full_cannot_manage_trust() {
        for op in [
            "state",
            "source",
            "sourceDependency",
            "variables",
            "expand",
            "frames",
            "snapshots",
            "breakpoints",
            "json",
            "threads",
            "wait",
        ] {
            assert!(allowed(Grant::Query, "debug", op));
        }
        for op in [
            "start",
            "stop",
            "step",
            "evaluate",
            "resume",
            "pause",
            "hotSwap",
            "downloadSource",
            "snapshot",
            "setBreakpoint",
            "clearBreakpoint",
        ] {
            assert!(!allowed(Grant::Query, "debug", op));
            assert!(allowed(Grant::Full, "debug", op));
        }
        for op in [
            "start",
            "stop",
            "restart",
            "forceStop",
            "compile",
            "saveConfig",
            "import",
            "remove",
            "package",
        ] {
            assert!(!allowed(Grant::Query, op, ""));
            assert!(allowed(Grant::Full, op, ""));
        }
        for op in [
            "browse",
            "scan",
            "rescan",
            "restore",
            "directories",
            "saveDirectory",
            "deleteDirectory",
            "pick",
            "permissions",
            "savePermissions",
            "unexpected",
        ] {
            assert!(!allowed(Grant::Full, op, ""));
        }
    }

    #[test]
    fn details_filter_environment_and_arguments() {
        let mut details = json!({"buildEnv":{"PASSWORD":"hidden","REGION":"east"},"runEnv":{"API_TOKEN":"hidden","EXTRA":"copy-hidden"},"vmOptions":["-Dsecret=hidden","-Xmx2g"],"args":["--password","hidden","--verbose"]});
        redact_details(&mut details);
        assert!(!details.to_string().contains("hidden"));
        assert_eq!(details["buildEnv"]["REGION"], "east");
        assert_eq!(details["args"][2], "--verbose");
        assert_eq!(details["vmOptions"][1], "-Xmx2g");
    }
}
