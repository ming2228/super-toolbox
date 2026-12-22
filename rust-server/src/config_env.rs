use std::{env, ffi::OsString};

/// Pass only the setting name, e.g. "DATA". An explicit empty value still wins.
pub fn var_os(name: &str) -> Option<OsString> {
    lookup(name, |key| env::var_os(key))
}

fn lookup(name: &str, get: impl Fn(&str) -> Option<OsString>) -> Option<OsString> {
    get(&format!("SUPER_TOOLBOX_{name}")).or_else(|| get(&format!("NODE_TOOLS_{name}")))
}

#[test]
fn prefers_current_prefix_and_accepts_legacy_settings() {
    let get = |key: &str| match key {
        "SUPER_TOOLBOX_BIND" => Some("localhost:9000".into()),
        "NODE_TOOLS_BIND" => Some("localhost:8080".into()),
        "SUPER_TOOLBOX_WEB" => Some(OsString::new()),
        "NODE_TOOLS_WEB" => Some("old".into()),
        "NODE_TOOLS_DATA" => Some("store".into()),
        _ => None,
    };
    assert_eq!(lookup("BIND", get), Some("localhost:9000".into()));
    assert_eq!(lookup("WEB", get), Some(OsString::new()));
    assert_eq!(lookup("DATA", get), Some("store".into()));
    assert_eq!(lookup("FONTS", get), None);
}
