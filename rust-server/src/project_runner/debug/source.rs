use super::*;
use std::{fs, io::Read};
mod archives;
#[cfg(test)]
mod tests;

pub(super) fn verify_dependency(class: &str, path: &str, cp: &str) -> Result<(), String> {
    archives::lookup(class, path, None, Some(cp))
        .map(|_| ())
        .map_err(|_| "未能从当前依赖旁的源码包读取该类，请检查本地仓库路径、版本或源码包内容".into())
}

pub(super) fn valid_class(s: &str) -> bool {
    !s.is_empty()
        && s.len() < 512
        && s.split('.').all(|p| {
            !p.is_empty()
                && p.chars()
                    .all(|c| c.is_alphanumeric() || c == '_' || c == '$')
        })
}
pub(super) fn safe(base: &Path, path: &Path) -> Result<(), String> {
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
pub(super) fn modules(s: &Snapshot) -> Result<Vec<String>, String> {
    let mut modules = super::super::idea::module_paths(&s.root, &s.config.profile)?;
    modules.retain(|module| {
        let base = s.root.join(module).join("src/main/java");
        safe(&s.root, &base).is_ok() && base.is_dir()
    });
    modules.sort_by_key(|module| module != &s.config.module);
    Ok(modules)
}

fn children(dir: &Path, path: &str) -> Reply {
    let mut items = Vec::new();
    for e in fs::read_dir(dir).map_err(|_| "无法读取源码目录")?.flatten() {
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
    Ok(json!(items))
}

const MAX_SOURCE: u64 = 1024 * 1024;

fn read_source(reader: impl Read, size: u64) -> Result<String, String> {
    let too_large = "源码文件大于 1 MiB";
    if size > MAX_SOURCE {
        return Err(too_large.into());
    }
    let mut text = String::new();
    reader.take(MAX_SOURCE + 1).read_to_string(&mut text)
        .map_err(|_| "无法读取源码，请检查文件和 UTF-8 编码")?;
    if text.len() as u64 > MAX_SOURCE {
        return Err(too_large.into());
    }
    Ok(text)
}

pub(super) fn source(s: &Snapshot, input: &Value, jdk: Option<&Path>, cp: Option<&str>) -> Reply {
    let class = field(input, "class");
    let requested = field(input, "module");
    let listing = field(input, "action") == "sources";
    let path = if class.is_empty() {
        field(input, "path").to_string()
    } else {
        if !valid_class(class) {
            return Err("无效类名".into());
        }
        class.split('$').next().unwrap().replace('.', "/") + ".java"
    };
    if path.contains(['\\', ':', '\0'])
        || (!path.is_empty() && path.split('/').any(|c| c.is_empty() || c.starts_with('.')))
        || Path::new(&path).is_absolute()
    {
        return Err("无效源码路径".into());
    }
    let available = modules(s)?;
    let by_class = !class.is_empty() && requested.is_empty() && !listing;
    let selected = if requested.is_empty() { &s.config.module } else { requested };
    if !by_class && !available.iter().any(|m| m == selected) {
        return Err("模块不在当前 Maven 项目中或缺少 src/main/java 目录".into());
    }
    if listing {
        let base = s.root.join(selected).join("src/main/java");
        let dir = base.join(&path);
        safe(&base, &dir)?;
        return children(&dir, &path);
    }
    let name = path.strip_suffix(".java").ok_or("只支持 Java 源码")?.replace('/', ".");
    for module in available.iter().filter(|m| by_class || m.as_str() == selected) {
        let base = s.root.join(module).join("src/main/java");
        let file = base.join(&path);
        if !files::exists(&file, false)? {
            continue;
        }
        safe(&base, &file)?;
        let reader = fs::File::open(file).map_err(|_| "无法打开源码文件")?;
        let size = reader.metadata().map_err(|_| "无法读取源码文件")?.len();
        let text = read_source(reader, size)?;
        return Ok(json!({"path":path,"class":name,"text":text,"module":module,
            "origin":"project","label":module}));
    }
    if by_class {
        return archives::lookup(&name, &path, jdk, cp);
    }
    Err("当前模块中未找到该 Java 源码，请检查模块与文件路径".into())
}