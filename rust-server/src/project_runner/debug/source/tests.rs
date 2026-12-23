use super::*;
use std::io::Write;

fn fixture(root: &Path) -> Snapshot {
    let root = root.canonicalize().unwrap();
    fs::write(root.join("pom.xml"), "<project><modules><module>app</module><module>lib</module></modules></project>").unwrap();
    for module in ["app", "lib", "other"] {
        let dir = root.join(module);
        fs::create_dir_all(dir.join("src/main/java/com")).unwrap();
        fs::write(dir.join("pom.xml"), "<project/>").unwrap();
    }
    serde_json::from_value(json!({
        "root": root, "id":"test", "config":{
            "name":"test","module":"app","main_class":"com.Main","jdk":"","settings":"",
            "profile":"","work_dir":".","build_env":{},"run_env":{},"missing":[],"vm_options":[],"args":[]
        }
    })).unwrap()
}

#[test]
fn reactor_source_is_module_scoped_and_accepts_inner_classes() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(dir.path());
    assert_eq!(modules(&s).unwrap(), ["app", "lib"]);
    let read = |input| source(&s, &input, None, None);
    let path = "com/Example.java";
    fs::write(s.root.join("lib/src/main/java").join(path), "lib").unwrap();
    let request = json!({"class":"com.Example$Nested"});
    let result = read(request.clone()).unwrap();
    assert_eq!(result["module"], "lib");
    assert_eq!(result["class"], "com.Example");
    assert_eq!(result["path"], path);
    assert_eq!(result["origin"], "project");
    assert_eq!(read(json!({"action":"sources","path":""})).unwrap()[0]["path"], "com");
    assert!(read(json!({"path":path})).is_err());
    fs::write(s.root.join("app/src/main/java").join(path), "app").unwrap();
    assert_eq!(read(request).unwrap()["text"], "app");
    assert_eq!(read(json!({"module":"lib","path":path})).unwrap()["text"], "lib");
    for module in ["other", "../lib", "app/../lib"] {
        assert!(read(json!({"module":module,"action":"sources"})).is_err());
    }
    for path in ["../Main.java", "com/../com/Example.java", "com/Example.java:alt.java", "com/password.txt"] {
        assert!(read(json!({"path":path})).is_err());
    }
}

fn archive(path: &Path, entry: &str, content: &str) {
    let mut zip = zip::ZipWriter::new(fs::File::create(path).unwrap());
    zip.start_file(entry, zip::write::SimpleFileOptions::default()).unwrap();
    zip.write_all(content.as_bytes()).unwrap();
    zip.finish().unwrap();
}

#[test]
fn jdk_sources_support_both_layouts_and_limit_decompressed_size() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(dir.path());
    let read = || source(&s, &json!({"class":"java.lang.String$CaseInsensitiveComparator"}), Some(&s.root), None);
    archive(&s.root.join("src.zip"), "java/lang/String.java", "legacy");
    assert_eq!(read().unwrap()["text"], "legacy");
    let zip = s.root.join("lib/src.zip");
    archive(&zip, "java.base/java/lang/String.java", "modern");
    let result = read().unwrap();
    assert_eq!(result["text"], "modern");
    assert_eq!(result["origin"], "jdk");
    assert_eq!(result["class"], "java.lang.String");
    archive(&zip, "java.base/java/lang/String.java", &"x".repeat(MAX_SOURCE as usize + 1));
    assert!(read().unwrap_err().contains("1 MiB"));
}

#[test]
fn only_classpath_dependencies_can_supply_source_archives() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(dir.path());
    let jar = s.root.join("example.jar");
    let cp = std::env::join_paths([jar.clone()]).unwrap();
    let request = json!({"class":"com.Example","classpath":cp.to_str(),"jdk":s.root});
    archive(&s.root.join("example-sources.jar"), "com/Example.java", "dependency");
    assert!(source(&s, &request, None, cp.to_str()).is_err());
    archive(&jar, "other/Example.class", "class");
    assert!(source(&s, &request, None, cp.to_str()).is_err());
    archive(&jar, "com/Example.class", "class");
    assert!(source(&s, &request, None, None).is_err());
    let result = source(&s, &request, None, cp.to_str()).unwrap();
    assert_eq!(result["origin"], "dependency");
    assert_eq!(result["label"], "example-sources.jar");
    assert_eq!(result["text"], "dependency");
}

#[test]
#[ignore = "requires JAVA_HOME and RUNNER_TEST_JAR with matching local sources"]
fn local_jdk_and_library_sources() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(dir.path());
    let home = PathBuf::from(std::env::var_os("JAVA_HOME").unwrap());
    let cp = std::env::var("RUNNER_TEST_JAR").unwrap();
    let get = |class: &str| source(&s, &json!({"class":class}), Some(&home), Some(&cp)).unwrap();
    let list = get("java.util.ArrayList");
    assert_eq!(list["origin"], "jdk");
    assert!(field(&list, "text").contains("class ArrayList"));
    let library = get("net.sf.cglib.proxy.Enhancer");
    assert_eq!(library["origin"], "dependency");
    assert!(field(&library, "text").contains("class Enhancer"));
}
