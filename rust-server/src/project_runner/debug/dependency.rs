use super::{files, source};
use std::{
    fs::File,
    io::{BufReader, Read},
    path::{Path, PathBuf},
};
use zip::ZipArchive;

pub(super) struct Dependency {
    pub coordinate: String,
    pub jar: PathBuf,
}

const UNKNOWN: &str = "无法确认当前依赖的 Maven 坐标，请手动补齐对应版本的源码包";

pub(super) fn resolve(cp: &str, class: &str) -> Result<Option<Dependency>, String> {
    if !source::valid_class(class) {
        return Err("无效类名".into());
    }
    if ["java.", "jdk.", "sun."]
        .iter()
        .any(|prefix| class.starts_with(prefix))
    {
        return Ok(None);
    }
    let entry = format!("{}.class", class.replace('.', "/"));
    for path in std::env::split_paths(cp).take(4096) {
        if !path.is_absolute() {
            continue;
        }
        if path.is_dir() {
            if path.join(&entry).is_file() {
                return Ok(None);
            }
            continue;
        }
        if path.extension().is_none_or(|ext| ext != "jar") || !path.is_file() {
            continue;
        }
        let jar = path.canonicalize().map_err(|_| UNKNOWN)?;
        if jar.metadata().map_err(|_| UNKNOWN)?.len() > 256 * 1024 * 1024 {
            return Err("运行类路径中的依赖过大，无法确认源码版本".into());
        }
        let reader = BufReader::new(File::open(&jar).map_err(|_| UNKNOWN)?);
        let mut zip = ZipArchive::new(reader).map_err(|_| UNKNOWN)?;
        if zip.index_for_name(&entry).is_some() {
            // Never fall through to a different version when the first owner is ambiguous.
            let coordinate = identify(&jar, &mut zip).ok_or(UNKNOWN)?;
            return Ok(Some(Dependency { coordinate, jar }));
        }
    }
    Ok(None)
}

fn coordinate(jar: &Path, group: &str, artifact: &str, version: &str) -> Option<String> {
    fn valid(s: &str) -> bool {
        s.len() <= 200
            && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && !s.ends_with('.')
            && !s.contains("..")
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    }
    if ![group, artifact, version].into_iter().all(valid)
        || version.eq_ignore_ascii_case("LATEST")
        || version.eq_ignore_ascii_case("RELEASE")
        || jar.file_name()?.to_str()? != format!("{artifact}-{version}.jar")
    {
        return None;
    }
    Some(format!("{group}:{artifact}:{version}"))
}

fn repository(jar: &Path) -> Option<String> {
    let version = jar.parent()?;
    let artifact = version.parent()?;
    let mut groups = Vec::new();
    for dir in artifact.parent()?.ancestors() {
        let name = dir.file_name()?.to_str()?;
        if name == "repository" {
            groups.reverse();
            return coordinate(
                jar,
                &groups.join("."),
                artifact.file_name()?.to_str()?,
                version.file_name()?.to_str()?,
            );
        }
        groups.push(name);
    }
    None
}

fn bounded(reader: impl Read, limit: u64) -> Option<String> {
    let mut text = String::new();
    reader.take(limit + 1).read_to_string(&mut text).ok()?;
    (text.len() as u64 <= limit).then_some(text)
}

fn adjacent_pom(jar: &Path) -> Option<String> {
    let pom = jar.with_extension("pom");
    if !files::exists(&pom, false).ok()? {
        return None;
    }
    let text = bounded(File::open(pom).ok()?, 1024 * 1024)?;
    let doc = roxmltree::Document::parse(&text).ok()?;
    let project = doc.root_element();
    if !project.has_tag_name("project") {
        return None;
    }
    let direct = |key: &str| project.children().find(|n| n.has_tag_name(key));
    let inherited = |key: &str| {
        direct(key)
            .or_else(|| direct("parent")?.children().find(|n| n.has_tag_name(key)))?
            .text()
            .map(str::trim)
    };
    coordinate(
        jar,
        inherited("groupId")?,
        direct("artifactId")?.text()?.trim(),
        inherited("version")?,
    )
}

fn identify(jar: &Path, zip: &mut ZipArchive<BufReader<File>>) -> Option<String> {
    let mut result = repository(jar);
    if let Some(pom) = adjacent_pom(jar) {
        if result.as_ref().is_some_and(|r| r != &pom) {
            return None;
        }
        result = Some(pom);
    }
    // Shaded jars can contain metadata for several dependencies.
    let keys: Vec<_> = zip
        .file_names()
        .filter(|name| name.starts_with("META-INF/maven/") && name.ends_with("/pom.properties"))
        .take(65)
        .map(str::to_owned)
        .collect();
    if keys.len() > 64 {
        return None;
    }
    for key in keys {
        let text = bounded(zip.by_name(&key).ok()?, 16 * 1024)?;
        let value = |name: &str| {
            text.lines()
                .filter_map(|line| line.split_once('='))
                .find(|(k, _)| k.trim() == name)
                .map(|(_, v)| v.trim())
        };
        let (group, artifact, version) = (value("groupId")?, value("artifactId")?, value("version")?);
        if key != format!("META-INF/maven/{group}/{artifact}/pom.properties") {
            return None;
        }
        if let Some(candidate) = coordinate(jar, group, artifact, version) {
            if result.as_ref().is_some_and(|r| r != &candidate) {
                return None;
            }
            result = Some(candidate);
        } else if jar.file_name()?.to_str()?.starts_with(&format!("{artifact}-")) {
            return None;
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Write};

    fn archive(jar: &Path, properties: Option<&str>) {
        fs::create_dir_all(jar.parent().unwrap()).unwrap();
        let mut writer = zip::ZipWriter::new(File::create(jar).unwrap());
        let options = zip::write::SimpleFileOptions::default();
        writer.start_file("org/demo/Api$Impl.class", options).unwrap();
        writer.start_file("java/lang/String.class", options).unwrap();
        if let Some(text) = properties {
            writer
                .start_file("META-INF/maven/org.demo/lib/pom.properties", options)
                .unwrap();
            writer.write_all(text.as_bytes()).unwrap();
        }
        writer.finish().unwrap();
    }

    const CLASS: &str = "org.demo.Api$Impl";

    #[test]
    fn first_binary_owns_the_exact_class() {
        let dir = tempfile::tempdir().unwrap();
        let jar = dir.path().join("repository/org/demo/lib/1.2/lib-1.2.jar");
        let other = dir.path().join("repository/org/demo/lib/2/lib-2.jar");
        archive(&jar, None);
        archive(&other, None);
        let paths = std::env::join_paths([&jar, &other]).unwrap();
        let cp = paths.to_str().unwrap();
        let dep = resolve(cp, CLASS).unwrap().unwrap();
        assert_eq!(dep.coordinate, "org.demo:lib:1.2");
        assert_eq!(dep.jar, jar.canonicalize().unwrap());
        assert!(resolve(cp, "org.demo.Api").unwrap().is_none());
        assert!(resolve(cp, "java.lang.String").unwrap().is_none());
        assert!(resolve(cp, "../bad").is_err());
        archive(&jar, Some("groupId=org.demo\nartifactId=lib\nversion=2"));
        assert!(resolve(cp, CLASS).is_err());
    }

    #[test]
    fn custom_repository_needs_matching_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let jar = dir.path().join("lib-1.jar");
        let cp = jar.to_str().unwrap();
        archive(&jar, None);
        assert!(resolve(cp, CLASS).is_err());
        archive(&jar, Some("groupId=org.demo\nartifactId=lib\nversion=1"));
        assert_eq!(resolve(cp, CLASS).unwrap().unwrap().coordinate, "org.demo:lib:1");
        archive(&jar, None);
        fs::write(
            jar.with_extension("pom"),
            "<project><parent><groupId>org.demo</groupId><version>1</version></parent>
             <artifactId>lib</artifactId></project>",
        )
        .unwrap();
        assert_eq!(resolve(cp, CLASS).unwrap().unwrap().coordinate, "org.demo:lib:1");
    }

    #[test]
    fn rejects_unsafe_or_dynamic_coordinates() {
        for group in ["-Dfoo", "a:b", "a/b", "a..b", "a & b", "a%VAR%"] {
            assert!(coordinate(Path::new("lib-1.jar"), group, "lib", "1").is_none());
        }
        for version in ["LATEST", "release", "[1,2)", "${rev}", "1;exit"] {
            let name = format!("lib-{version}.jar");
            assert!(coordinate(Path::new(&name), "org.demo", "lib", version).is_none());
        }
    }
}
