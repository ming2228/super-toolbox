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
        for name in [
            "http-mock.js",
            "schema.json",
            "catalog.json",
            "lua.js",
            "wasi.js",
            "typescript.js",
            "mysql.js",
            "sqlite.js",
            "postgresql.js",
            "editor.js",
            "java.js",
        ] {
            let input = path.with_file_name(name);
            println!("cargo:rerun-if-changed={}", input.display());
            std::fs::copy(input, out.with_file_name(name)).unwrap();
        }
        std::fs::copy(
            path.with_file_name("fonts.js"),
            out.with_file_name("fonts.js"),
        )
        .unwrap();
        let storage = path.with_file_name("storage.js");
        println!("cargo:rerun-if-changed={}", storage.display());
        std::fs::copy(storage, out.with_file_name("storage.js")).unwrap();
        build_mcp(&out, Some(path.with_file_name("mcp-runtime.cjs")));
        return;
    }
    build_mcp(&out, None);
    println!("cargo:rerun-if-env-changed=SUPER_TOOLBOX_PRODUCT_NAME");
    println!("cargo:rerun-if-env-changed=SUPER_TOOLBOX_DISPLAY_VERSION");
    for path in [
        "scripts",
        "src/storage/redis/native/delete_list.lua",
        "../shared",
        "../pnpm-lock.yaml",
        "../app-client/src-tauri/tauri.conf.json",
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

fn build_mcp(out: &std::path::Path, prebuilt: Option<PathBuf>) {
    let target = out.with_file_name("mcp-runtime.cjs");
    if let Some(path) = prebuilt {
        println!("cargo:rerun-if-changed={}", path.display());
        if path.is_file() {
            let quick = path.with_file_name("mcp-quickjs.js");
            println!("cargo:rerun-if-changed={}", quick.display());
            std::fs::copy(quick, out.with_file_name("mcp-quickjs.js")).unwrap();
            std::fs::copy(path, target).unwrap();
            return;
        }
    }
    for path in [
        "scripts/build-mcp.mjs",
        "scripts/mcp-runtime.js",
        "scripts/mcp-quickjs.js",
        "../client/src/components/jsonEditor",
        "../client/src/components/databaseScripts.ts",
        "../client/src/http/databaseExportProcessing.ts",
        "../shared",
        "../pnpm-lock.yaml",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    assert!(
        Command::new("node")
            .arg("scripts/build-mcp.mjs")
            .arg(target)
            .status()
            .unwrap()
            .success(),
        "MCP runtime build failed. Run pnpm install --frozen-lockfile in the repository root."
    );
}
