use super::*;
use std::fs;

pub(super) fn valid_class(s: &str) -> bool {
    !s.is_empty()
        && s.len() < 512
        && s.split('.').all(|p| {
            !p.is_empty()
                && p.chars()
                    .all(|c| c.is_alphanumeric() || c == '_' || c == '$')
        })
}
fn safe(base: &Path, path: &Path) -> Result<(), String> {
    if !path.starts_with(base) || path.canonicalize().ok().as_deref() != Some(path) {
        return Err("文件不存在或不在授权模块内".into());
    }
    Ok(())
}
pub(super) fn bytecode(s: &Snapshot, class: &str) -> Result<Vec<u8>, String> {
    if !valid_class(class) {
        return Err("无效类名".into());
    }
    let path = s
        .root
        .join(&s.config.module)
        .join("target/classes")
        .join(class.replace('.', "/") + ".class");
    safe(&s.root, &path)?;
    if !path.is_file() || path.metadata().map_err(|_| "读取失败")?.len() > 8 * 1024 * 1024 {
        return Err("class 文件不可用或过大".into());
    }
    fs::read(path).map_err(|_| "请先重新编译".into())
}
pub(super) fn source(s: &Snapshot, input: &Value) -> Result<Value, String> {
    let base = s.root.join(&s.config.module).join("src/main/java");
    safe(&s.root, &base)?;
    let class = field(input, "class");
    let path = if !class.is_empty() {
        if !valid_class(class) {
            return Err("无效类名".into());
        }
        class.split('$').next().unwrap().replace('.', "/") + ".java"
    } else {
        field(input, "path").to_string()
    };
    if path.contains(['\\', ':'])
        || path.split('/').any(|c| c.starts_with('.'))
        || Path::new(&path).is_absolute()
    {
        return Err("无效源码路径".into());
    }
    let file = base.join(&path);
    safe(&base, &file)?;
    if field(input, "action") == "sources" {
        let mut items = Vec::new();
        for e in fs::read_dir(file)
            .map_err(|_| "无法读取源码目录")?
            .flatten()
        {
            let Some(name) = e.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let Ok(t) = e.file_type() else { continue };
            if name.starts_with('.') || !(t.is_dir() || t.is_file() && name.ends_with(".java")) {
                continue;
            }
            if items.len() >= 4096 {
                return Err("目录过大".into());
            }
            let child = if path.is_empty() {
                name.clone()
            } else {
                format!("{path}/{name}")
            };
            items.push(json!({"name":name,"path":child,"directory":t.is_dir()}));
        }
        items.sort_by_key(|i| (!i["directory"].as_bool().unwrap(), i["name"].to_string()));
        return Ok(json!(items));
    }
    let name = path
        .strip_suffix(".java")
        .ok_or("只支持 Java 源码")?
        .replace('/', ".");
    if !file.is_file() || file.metadata().map_err(|_| "读取失败")?.len() > 1024 * 1024 {
        return Err("源码文件不可用或大于 1 MiB".into());
    }
    let text = fs::read_to_string(file).map_err(|_| "请使用 UTF-8 源码")?;
    Ok(json!({"path":path,"class":name,"text":text}))
}
