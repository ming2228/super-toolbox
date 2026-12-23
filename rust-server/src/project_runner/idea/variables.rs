use super::*;

type Properties<'a, 'b> = BTreeMap<&'a str, Node<'a, 'b>>;

// Resolve only exact property aliases. Missing, cyclic or dynamic switch values
// cannot prove that an execution will enforce a requirement.
fn resolve<'a>(mut value: &'a str, props: &Properties<'a, '_>) -> Option<&'a str> {
    for _ in 0..32 {
        if !value.contains("${") {
            return Some(value);
        }
        let name = value.strip_prefix("${")?.strip_suffix('}')?;
        value = props.get(name)?.text()?.trim();
    }
    None
}

fn setting<'a>(plugin: Node<'a, '_>, exec: Node<'a, '_>, tag: &'static str) -> Option<&'a str> {
    [exec, plugin]
        .into_iter()
        .flat_map(|n| children(n, "configuration"))
        .flat_map(|n| children(n, tag))
        .next()
        .map(|n| n.text().unwrap_or_default().trim())
}

fn executions<'a, 'b>(plugin: Node<'a, 'b>) -> impl Iterator<Item = Node<'a, 'b>> {
    children(plugin, "executions").flat_map(|n| children(n, "execution"))
}

fn skipped(plugin: Node<'_, '_>, exec: Node<'_, '_>, props: &Properties<'_, '_>) -> bool {
    field(exec, "phase") == "none"
        || setting(plugin, exec, "skip")
            .or_else(|| {
                if field(plugin, "artifactId") == "maven-enforcer-plugin" {
                    props.get("enforcer.skip").and_then(|p| p.text())
                } else {
                    None
                }
            })
            .and_then(|v| resolve(v, props))
            .is_some_and(|v| v.eq_ignore_ascii_case("true"))
}

fn enforced(plugin: Node<'_, '_>, exec: Node<'_, '_>, props: &Properties<'_, '_>) -> bool {
    if field(plugin, "artifactId") != "maven-enforcer-plugin"
        || !matches!(field(plugin, "groupId"), "" | "org.apache.maven.plugins")
        || !matches!(
            field(exec, "phase"),
            "" | "validate"
                | "initialize"
                | "generate-sources"
                | "process-sources"
                | "generate-resources"
                | "process-resources"
                | "compile"
        )
        || !children(exec, "goals")
            .flat_map(|n| children(n, "goal"))
            .any(|n| n.text().is_some_and(|v| v.trim() == "enforce"))
    {
        return false;
    }
    for (tag, prop, expected) in [
        ("skip", "enforcer.skip", "false"),
        ("fail", "enforcer.fail", "true"),
    ] {
        if let Some(raw) =
            setting(plugin, exec, tag).or_else(|| props.get(prop).and_then(|p| p.text()))
        {
            if !resolve(raw.trim(), props).is_some_and(|v| v.eq_ignore_ascii_case(expected)) {
                return false;
            }
        }
    }
    setting(plugin, exec, "rulesToSkip").is_none()
        && setting(plugin, exec, "rulesToExecute").is_none()
        && !props.contains_key("enforcer.skipRules")
        && !props.contains_key("enforcer.rules")
}

#[derive(Default)]
struct References {
    // A property used by both a skipped and a live execution stays visible.
    live: BTreeSet<String>,
    skipped: BTreeSet<String>,
}
impl References {
    fn scan(&mut self, node: Node<'_, '_>, enabled: bool) {
        for n in node.descendants() {
            let text = n.is_text().then(|| n.text()).flatten();
            for value in text.into_iter().chain(n.attributes().map(|a| a.value())) {
                for part in value.split("${").skip(1) {
                    if let Some((name, _)) = part.split_once('}') {
                        let set = if enabled {
                            &mut self.live
                        } else {
                            &mut self.skipped
                        };
                        set.insert(name.into());
                    }
                }
            }
        }
    }
    fn expand(&mut self, props: &Properties<'_, '_>) {
        // Follow aliases iteratively, visiting each property at most once per set.
        for set in [&mut self.live, &mut self.skipped] {
            let mut queue: Vec<_> = set.iter().cloned().collect();
            while let Some(name) = queue.pop() {
                if let Some(p) = props.get(name.as_str()) {
                    for part in p.text().unwrap_or_default().split("${").skip(1) {
                        if let Some((key, _)) = part.split_once('}') {
                            if set.insert(key.into()) {
                                queue.push(key.to_owned())
                            }
                        }
                    }
                }
            }
        }
    }
}

impl Reactor {
    pub(super) fn collect_variables(
        &mut self,
        module: &str,
        active: &[Node<'_, '_>],
        props: &Properties<'_, '_>,
    ) {
        let mut refs = References::default();
        for &scope in active {
            for section in scope.children().filter(Node::is_element) {
                match section.tag_name().name() {
                    "profiles" | "activation" | "properties" => continue,
                    "build" => {}
                    _ => {
                        refs.scan(section, true);
                        continue;
                    }
                }
                for block in section.children().filter(Node::is_element) {
                    if !block.has_tag_name("plugins") {
                        refs.scan(block, !block.has_tag_name("pluginManagement"));
                        continue;
                    }
                    for plugin in children(block, "plugin") {
                        let mut live = false;
                        for exec in executions(plugin) {
                            let enabled = !skipped(plugin, exec, props);
                            live |= enabled;
                            refs.scan(exec, enabled);
                            let strict = enabled && enforced(plugin, exec, props);
                            let own = children(exec, "configuration")
                                .flat_map(|c| children(c, "rules"))
                                .next();
                            let rules = own.or_else(|| {
                                children(plugin, "configuration")
                                    .flat_map(|c| children(c, "rules"))
                                    .next()
                            });
                            for rule in rules
                                .into_iter()
                                .flat_map(|r| children(r, "requireEnvironmentVariable"))
                            {
                                let name = field(rule, "variableName");
                                let Some(name) = resolve(name, props) else {
                                    continue;
                                };
                                if check_env_key(name).is_err() {
                                    continue;
                                }
                                self.record(name, enabled);
                                if strict && matches!(field(rule, "level"), "" | "ERROR") {
                                    self.checks
                                        .entry(module.to_owned())
                                        .or_default()
                                        .insert(name.to_owned());
                                }
                            }
                        }
                        for n in plugin
                            .children()
                            .filter(Node::is_element)
                            .filter(|n| !n.has_tag_name("executions"))
                        {
                            refs.scan(n, live);
                        }
                    }
                }
            }
        }
        refs.expand(props);
        // A standalone property may be consumed by filtering or a plugin not
        // visible in this POM. Keep it as a hint, never an implicit requirement.
        for (name, p) in props {
            if !refs.live.contains(*name) && !refs.skipped.contains(*name) {
                refs.scan(*p, true);
            }
        }
        refs.expand(props);
        for name in refs.live.union(&refs.skipped) {
            if let Some(key) = name.strip_prefix("env.") {
                let fallback = props
                    .get(name.as_str())
                    .is_some_and(|n| n.text().is_some_and(|v| !v.trim().is_empty()));
                self.record(key, refs.live.contains(name) && !fallback);
            }
        }
    }

    pub(super) fn required(&self, module: &str) -> BTreeSet<String> {
        self.checks
            .iter()
            .filter(|(path, _)| module == "." || path.as_str() == module)
            .flat_map(|(_, vars)| vars.iter().cloned())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn profile_switch_follows_skipped_aliases_and_shared_references() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(root.join("pom.xml"),r#"<project><properties>
            <skip.all>true</skip.all><skip.job>${skip.all}</skip.job>
            <db.url>${env.JOB_URL}</db.url><jdbc>${db.url}</jdbc>
            <also.used>${env.BOTH}</also.used>
        </properties>
        <profiles><profile><id>run</id><properties><skip.all>false</skip.all></properties></profile></profiles>
        <build><plugins><plugin><artifactId>example-plugin</artifactId>
        <configuration><url>${jdbc}</url></configuration>
        <executions><execution><phase>compile</phase><configuration>
           <skip>${skip.job}</skip><url>${db.url}</url><name>${also.used}</name>
           <pass>${env.JOB_PASS}</pass>
        </configuration></execution></executions></plugin>
        <plugin><executions><execution><configuration><name>${also.used}</name></configuration></execution></executions></plugin>
        </plugins></build></project>"#).unwrap();
        let defaults = manual::discover(&root, None, None).unwrap();
        assert_eq!(defaults["optional"], json!(["JOB_PASS", "JOB_URL"]));
        assert_eq!(defaults["suggested"], json!(["BOTH"]));
        let active = manual::discover(&root, Some("run"), None).unwrap();
        assert_eq!(active["suggested"], json!(["BOTH", "JOB_PASS", "JOB_URL"]));
        assert_eq!(active["required"], json!([]));
    }

    #[test]
    fn enforce_only_certain_active_rules_for_selected_module() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(
            root.join("pom.xml"),
            "<project><modules><module>other</module></modules></project>",
        )
        .unwrap();
        fs::create_dir(root.join("other")).unwrap();
        for (skip, fail, phase, hard) in [
            ("false", "true", "validate", true),
            ("true", "true", "validate", false),
            ("${unknown}", "true", "validate", false),
            ("false", "false", "validate", false),
            ("false", "true", "verify", false),
        ] {
            fs::write(root.join("other/pom.xml"),format!(r#"<project><build><plugins>
                <plugin><artifactId>maven-enforcer-plugin</artifactId>
                <configuration><skip>{skip}</skip><fail>{fail}</fail>
                  <rules><requireEnvironmentVariable><variableName>EXPLICIT</variableName></requireEnvironmentVariable></rules>
                </configuration><executions><execution><phase>{phase}</phase><goals><goal>enforce</goal></goals></execution></executions></plugin>
                </plugins></build></project>"#)).unwrap();
            let view = manual::discover(&root, None, Some("other")).unwrap();
            assert_eq!(view["required"] == json!(["EXPLICIT"]), hard);
            assert_eq!(
                manual::discover(&root, None, Some("sibling")).unwrap()["required"],
                json!([])
            );
            if skip == "true" {
                assert_eq!(view["optional"], json!(["EXPLICIT"]));
            }
        }
    }
}
