use std::{env, path::PathBuf, process::Command};
fn main() {
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("http.js");
    println!("cargo:rerun-if-env-changed=SUPER_TOOLBOX_HTTP_BUNDLE");
    println!("cargo:rerun-if-env-changed=NODE_TOOLS_HTTP_BUNDLE");
    if let Some(path) =
        env::var_os("SUPER_TOOLBOX_HTTP_BUNDLE").or_else(|| env::var_os("NODE_TOOLS_HTTP_BUNDLE"))
    {
        println!("cargo:rerun-if-changed={}", path.to_string_lossy());
        let path = PathBuf::from(path);
        std::fs::copy(&path, &out).unwrap();
        std::fs::copy(
            path.with_file_name("images.js"),
            out.with_file_name("images.js"),
        )
        .unwrap();
        std::fs::copy(
            path.with_file_name("fonts.js"),
            out.with_file_name("fonts.js"),
        )
        .unwrap();
        let storage = path.with_file_name("storage.js");
        println!("cargo:rerun-if-changed={}", storage.display());
        std::fs::copy(storage, out.with_file_name("storage.js")).unwrap();
        return;
    }
    for path in [
        "scripts",
        "../server/src/shared",
        "../server/src/mcp",
        "../server/src/utils",
        "../server/src/routes",
        "../server/src/entity",
        "../shared",
        "../pnpm-lock.yaml",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    assert!(
        Command::new("node")
            .arg("scripts/build.mjs")
            .arg(out)
            .status()
            .unwrap()
            .success(),
        "HTTP script build failed. Run pnpm install --frozen-lockfile in the repository root."
    );
}
