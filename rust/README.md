# image_pipeline

Rust pixel pipeline for image-tools. It consumes the same camelCase `ImageOps` JSON as `client/src/utils/imageToolsTypes.ts` and applies the same formulas as `client/src/utils/imageToolsPipeline.ts`.

The RGBA `color` trim mode currently runs in the Worker pipeline. The compute scheduler routes this mode directly to the Worker, including when trim is disabled, so existing WASM builds can continue handling the legacy trim modes.

WASM export:

```rust
apply_ops(data: &[u8], width: u32, height: u32, ops_json: &str) -> { data: Uint8Array, width, height }
```

There is no Node API. Sources live only in this directory.

## Build WASM (from repo root)

```bash
# from repo root
wasm-pack build rust --target web --out-dir client/src/wasm/image-pipeline
```

Requires `rustc`, `cargo`, and `wasm-pack`. If the generated module is missing, the page must treat a failed dynamic import as WASM init failure and fall back to the Worker.

## Tests

```bash
cargo test
```

Run from this `rust/` directory when the toolchain is available.
