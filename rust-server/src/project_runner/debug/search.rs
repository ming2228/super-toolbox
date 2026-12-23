use super::{field, json, source, Instant, Reply, Snapshot, Value};
use regex::{Regex, RegexBuilder};
use std::{fs, io::Read, sync::LazyLock};

static SCANS: LazyLock<tokio::sync::Semaphore> = LazyLock::new(|| tokio::sync::Semaphore::new(3));

fn pattern(input: &Value) -> Result<Regex, String> {
    let query = field(input, "query");
    if query.trim().is_empty() || query.len() > 512 {
        return Err("请输入有效关键词，最长 512 字节".into());
    }
    let mut expr = if input["regex"] == true {
        query.to_owned()
    } else if input["kind"] == "files" && input["whole"] != true && query.chars().count() <= 64 {
        // Prefer an exact substring. Initials also work, e.g. OTC for OrderTaskController.
        let pieces = query.chars().map(|c| regex::escape(&c.to_string())).collect::<Vec<_>>();
        format!("(?:{}|{})", regex::escape(query), pieces.join("[^/]*?"))
    } else {
        regex::escape(query)
    };
    if input["whole"] == true {
        expr = format!(r"\b(?:{expr})\b");
    }
    RegexBuilder::new(&expr)
        .size_limit(1 << 20)
        .dfa_size_limit(1 << 20)
        .case_insensitive(input["caseSensitive"] != true)
        .build()
        .map_err(|_| "正则表达式无效或过于复杂".into())
}

// Trim long lines around the match. Browser string offsets count UTF-16 units.
fn hit(text: &str, m: regex::Match<'_>) -> (String, usize, usize) {
    let left = text.floor_char_boundary(m.start().saturating_sub(160));
    let right = text.ceil_char_boundary((m.end() + 200).min(text.len()).min(m.start() + 600));
    let start = text[left..m.start()].encode_utf16().count() + usize::from(left > 0);
    let end = start + text[m.start()..right.min(m.end())].encode_utf16().count();
    let mut snippet = String::new();
    if left > 0 { snippet.push('…'); }
    snippet.push_str(&text[left..right]);
    if right < text.len() { snippet.push('…'); }
    (snippet, start, end)
}

pub(super) fn find(s: &Snapshot, input: &Value) -> Reply {
    let _permit = SCANS.try_acquire().map_err(|_| "正在搜索，请稍后重试")?;
    let start = Instant::now();
    let regex = pattern(input)?;
    let files = match field(input, "kind") {
        "files" => true,
        "code" => false,
        _ => return Err("搜索类型无效".into()),
    };
    let mut items = Vec::new();
    let mut truncated = false;
    let mut bytes = 0;
    let mut visited = 0;
    let mut modules = source::modules(s)?;
    if input["all"] != true {
        modules.retain(|m| m == &s.config.module);
    }
    'scan: for module in modules {
        let base = s.root.join(&module).join("src/main/java");
        source::safe(&s.root, &base)?;
        let mut stack = vec![base.clone()];
        while let Some(dir) = stack.pop() {
            if source::safe(&base, &dir).is_err() { continue; }
            let Ok(entries) = fs::read_dir(&dir) else { continue };
            let mut entries: Vec<_> = entries.flatten().take(20_001 - visited).collect();
            visited += entries.len();
            if visited > 20_000 { truncated = true; break 'scan; }
            entries.sort_by_key(|e| e.file_name());
            for entry in entries {
                if start.elapsed().as_secs() >= 6 || bytes >= 96 * 1024 * 1024 {
                    truncated = true;
                    break 'scan;
                }
                let Ok(kind) = entry.file_type() else { continue };
                if entry.file_name().to_string_lossy().starts_with('.') { continue; }
                let file = entry.path();
                if kind.is_dir() {
                    stack.push(file);
                    continue;
                }
                if !kind.is_file() || file.extension().is_none_or(|e| e != "java") { continue; }
                let Some(path) = file.strip_prefix(&base).ok().and_then(|p| p.to_str()) else { continue };
                let path = path.replace('\\', "/");
                if files && !regex.is_match(&path) { continue; }
                if source::safe(&base, &file).is_err()
                    || !file.metadata().is_ok_and(|m| m.len() <= 1024 * 1024) { continue; }
                let mut content = String::new();
                if !files {
                    let Ok(reader) = fs::File::open(&file) else { continue };
                    if reader.take(1_048_577).read_to_string(&mut content).is_err()
                        || content.len() > 1_048_576 { continue; }
                    bytes += content.len();
                }
                let lines = if files { &path } else { &content };
                let class = path.strip_suffix(".java").unwrap().replace('/', ".");
                for (i, line) in lines.lines().enumerate() {
                    let Some(m) = regex.find(line) else { continue };
                    if items.len() >= 400 {
                        truncated = true;
                        break 'scan;
                    }
                    let (text, start, end) = hit(line, m);
                    items.push(json!({"module":module, "path":path, "class":class,
                        "line":i + 1, "text":text, "start":start, "end":end}));
                }
            }
        }
    }
    Ok(json!({"items":items,"truncated":truncated}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn searches_scoped_modules_with_browser_offsets() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::write(root.join("pom.xml"), "<project><modules><module>api</module><module>impl</module></modules></project>").unwrap();
        for name in ["api", "impl"] {
            let dir = root.join(name);
            fs::create_dir_all(dir.join("src/main/java/demo")).unwrap();
            fs::write(dir.join("pom.xml"), format!("<project><artifactId>{name}</artifactId></project>")).unwrap();
            fs::write(dir.join("src/main/java/demo/App.java"), "getOrderId\n😀 getOrder();").unwrap();
        }
        let s = serde_json::from_value(json!({"root":root,"id":"x","config":{
            "name":"test","module":"api","main_class":"demo.App","jdk":"","settings":"",
            "profile":"","work_dir":root,"build_env":{},"run_env":{},"missing":[],"vm_options":[],"args":[]
        }})).unwrap();
        let mut input = json!({"kind":"code","query":"getorder","whole":true});
        let result = find(&s, &input).unwrap();
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["line"], 2);
        assert_eq!(items[0]["start"], 3);
        assert_eq!(items[0]["class"], "demo.App");
        input["all"] = json!(true);
        assert_eq!(find(&s, &input).unwrap()["items"].as_array().unwrap().len(), 2);
        assert!(pattern(&json!({"query":"[","regex":true})).is_err());
        assert!(pattern(&json!({"kind":"files","query":"OTC"})).unwrap()
            .is_match("service/OrderTaskController.java"));
        assert_eq!(find(&s, &json!({"query":"app.java","kind":"files"})).unwrap()["items"][0]["path"], "demo/App.java");
    }
}
