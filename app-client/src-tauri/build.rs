fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_capture_stream();
    }
    tauri_build::build()
}

fn build_capture_stream() {
    let source = "src/capture_native/stream.m";
    let object = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("stream.o");
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => panic!("Unsupported macOS target {other}"),
    };
    println!("cargo:rerun-if-changed={source}");
    let status = std::process::Command::new("xcrun")
        .args(["--sdk", "macosx", "clang", "-arch", arch])
        .args([
            "-fobjc-arc",
            "-O2",
            "-mmacosx-version-min=11.0",
            "-c",
            source,
            "-o",
        ])
        .arg(&object)
        .status()
        .expect("Cannot run the macOS compiler");
    assert!(status.success(), "Cannot compile {source}");
    println!("cargo:rustc-link-arg={}", object.display());
    // Keep the original screenshot path usable on pre-ScreenCaptureKit systems.
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
    for framework in ["Foundation", "CoreMedia", "CoreVideo", "Accelerate"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
