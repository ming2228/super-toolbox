// Run with the wasm32-unknown-unknown Rust standard library installed.
// The checked-in artifact keeps Web-only builds independent of Rust.
import {execFileSync} from "node:child_process";
import {copyFileSync,readFileSync,writeFileSync,readdirSync} from "node:fs";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
const cwd=fileURLToPath(new URL(".",import.meta.url));
const target=resolve(cwd,process.env.CARGO_TARGET_DIR || "target");
const binary=resolve(cwd,"../../client/src/utils/json-index.wasm");
const stamp=resolve(cwd,"wasm.sha256");
const build=process.argv.includes("--build");
if(build) {
	execFileSync("cargo",["build","--locked","--lib","--release","--target","wasm32-unknown-unknown","--target-dir",target],{cwd,stdio:"inherit"});
	copyFileSync(resolve(target,"wasm32-unknown-unknown/release/json_preflight.wasm"),binary);
}
const hash=createHash("sha256");
for(const name of ["Cargo.toml","Cargo.lock",...readdirSync(resolve(cwd,"src")).filter(n=>n.endsWith(".rs")).sort().map(n=>"src/"+n)]) {
	hash.update(name).update(readFileSync(resolve(cwd,name),"utf8").replaceAll("\r\n","\n"));
}
const digest=hash.update(readFileSync(binary)).digest("hex");
if(build) writeFileSync(stamp,digest+"\n");
else if(readFileSync(stamp,"utf8").trim()!==digest) throw Error("JSON 执行器已更新，请先运行 pnpm --filter client run build:json-index");
