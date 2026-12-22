use super::*;
use std::{
    fs,
    net::TcpListener,
    process::Command,
    time::{Duration, Instant},
};

fn next(vm: &mut Vm) -> Hit {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(8) {
        if let Some(hit) = vm.poll().unwrap() {
            return hit;
        }
        assert_eq!(vm.warnings(), Vec::<String>::new());
    }
    panic!("hit timeout")
}

#[test]
#[ignore = "requires javac, java and local TCP sockets"]
fn debug_java() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("Example.java");
    fs::write(
        &source,
        r#"import java.util.*;
class Example {
 int field = 42;
 public static void main(String[] args) throws Exception {
    Example item = new Example();
    List<String> list = new ArrayList<>(Arrays.asList("abc","xyz"));
    long[] numbers = new long[]{-222L, 444L};
    int a = -42; Map<String,Integer> map = new HashMap<>(); map.put("one",1); List<String> linked = new LinkedList<>(list);
    a++;
    int before = item.result();
    int after = item.result();
    if(before != 42 || after != 43) throw new AssertionError();
    Thread.sleep(500);
 }
 int result(){
    return field;
 }
}"#,
    )
    .unwrap();
    assert!(Command::new("javac")
        .arg("-g")
        .arg(&source)
        .status()
        .unwrap()
        .success());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut child = Command::new("java")
        .arg(format!(
            "-agentlib:jdwp=transport=dt_socket,server=n,suspend=y,address={}",
            listener.local_addr().unwrap()
        ))
        .args(["-cp", ".", "Example"])
        .current_dir(tmp.path())
        .spawn()
        .unwrap();
    let start = Instant::now();
    let stream = loop {
        if let Ok((socket, _)) = listener.accept() {
            break socket;
        }
        assert!(child.try_wait().unwrap().is_none() && start.elapsed() < Duration::from_secs(8));
        std::thread::sleep(Duration::from_millis(20));
    };
    let mut vm = Vm::connect(stream).unwrap();
    vm.set("Example", 9).unwrap();
    vm.resume().unwrap();
    let hit = next(&mut vm);
    assert!(!hit.step && hit.class == "Example" && hit.line == 9);
    assert!(vm
        .threads()
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["id"] == hit.thread));
    let frames = vm.frames(&hit.thread).unwrap();
    assert_eq!(frames[0]["method"], "main");
    let vars = vm
        .variables(&hit.thread, frames[0]["id"].as_str().unwrap())
        .unwrap();
    let var = |key: &str| {
        vars.as_array()
            .unwrap()
            .iter()
            .find(|v| v["name"] == key)
            .unwrap()
    };
    assert_eq!(var("a")["value"], "-42");
    for (key, offset, expected) in [
        ("numbers", 0, "-222"),
        ("list", 1, "xyz"),
        ("item", 0, "42"),
        ("map", 0, "1"),
        ("linked", 1, "xyz"),
    ] {
        let page = vm
            .expand(var(key)["objectId"].as_str().unwrap(), offset)
            .unwrap();
        assert_eq!(page[0]["value"], expected)
    }
    vm.step(&hit.thread, "over").unwrap();
    let step = next(&mut vm);
    assert!(step.step && step.line == 10);
    vm.step(&hit.thread, "into").unwrap();
    let step = next(&mut vm);
    assert!(step.step && step.line == 16);
    vm.step(&hit.thread, "out").unwrap();
    let step = next(&mut vm);
    assert!(step.step && step.class == "Example");
    vm.set("Example", 16).unwrap();
    let updated = fs::read_to_string(&source)
        .unwrap()
        .replace("return field;", "return field + 1;");
    fs::write(&source, updated).unwrap();
    assert!(Command::new("javac")
        .arg("-g")
        .arg(&source)
        .status()
        .unwrap()
        .success());
    vm.redefine(
        "Example",
        &fs::read(tmp.path().join("Example.class")).unwrap(),
    )
    .unwrap();
    assert!(vm.warnings().is_empty());
    vm.clear("Example", 9).unwrap();
    vm.resume().unwrap();
    let hit = next(&mut vm);
    assert!(!hit.step && hit.line == 16);
    vm.clear("Example", 16).unwrap();
    vm.resume().unwrap();
    vm.pause().unwrap();
    assert!(!vm
        .frames(&hit.thread)
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
    vm.resume().unwrap();
    assert!(child.wait().unwrap().success());
}
