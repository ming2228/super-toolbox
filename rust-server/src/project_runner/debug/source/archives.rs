use super::*;
use std::io::BufReader;

// Only read an exact Java entry in memory. Never extract or accept an archive path from a request.
fn entry(file: &Path, path: &str, jdk: bool) -> Option<Result<(String, String), String>> {
    if !files::exists(file, false).ok()? || file.metadata().ok()?.len() > 128 * 1024 * 1024 {
        return None;
    }
    let mut zip = zip::ZipArchive::new(BufReader::new(fs::File::open(file).ok()?)).ok()?;
    let key = if jdk {
        // Java 8 stores package names at the root, Java 9+ prefixes them with a module.
        zip.file_names().find(|name| {
            *name == path || name.split_once('/').is_some_and(|(module, rest)| {
                valid_class(module) && rest == path
            })
        })?.to_owned()
    } else {
        path.to_owned()
    };
    let source = zip.by_name(&key).ok()?;
    let size = source.size();
    Some(read_source(source, size).map(|text| (key, text)))
}

pub(super) fn lookup(class: &str, path: &str, jdk: Option<&Path>, cp: Option<&str>) -> Reply {
    if let Some(home) = jdk.and_then(|p| p.canonicalize().ok()) {
        for archive in ["lib/src.zip", "src.zip"] {
            if let Some(result) = entry(&home.join(archive), path, true) {
                let (key, text) = result?;
                let mut label = crate::project_runner::environment::jdk_major(&home)
                    .map(|v| format!("JDK {v}"))
                    .unwrap_or_else(|| "JDK".to_owned());
                if key != path {
                    label.push_str(" · ");
                    label.push_str(key.split('/').next().unwrap());
                }
                return Ok(json!({"class":class,"path":key,"text":text,"origin":"jdk","label":label}));
            }
        }
    }
    for jar in std::env::split_paths(cp.unwrap_or_default()).take(4096) {
        if !jar.is_absolute() || jar.extension().is_none_or(|ext| ext != "jar") {
            continue;
        }
        let Ok(jar) = jar.canonicalize() else { continue };
        if !jar.is_file() {
            continue;
        }
        let Some(stem) = jar.file_stem().and_then(|n| n.to_str()) else { continue };
        let label = format!("{stem}-sources.jar");
        if let Some(result) = entry(&jar.with_file_name(&label), path, false) {
            // A classifier or similarly named sources jar can contain unrelated classes.
            let bytecode = format!("{}.class", class.replace('.', "/"));
            let Ok(reader) = fs::File::open(&jar) else { continue };
            let Ok(binary) = zip::ZipArchive::new(BufReader::new(reader)) else { continue };
            if binary.index_for_name(&bytecode).is_none() {
                continue;
            }
            let (_, text) = result?;
            return Ok(json!({"class":class,"path":path,"text":text,"origin":"dependency","label":label}));
        }
    }
    Err(format!("未找到 {class} 的源码，请检查项目模块、当前 JDK 的 src.zip 或运行类路径中依赖旁的 -sources.jar"))
}
