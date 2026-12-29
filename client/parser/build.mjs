import {execFileSync} from "node:child_process";
import {chmodSync, copyFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {homedir} from "node:os";
import {resolve} from "node:path";

const cwd = fileURLToPath(new URL(".", import.meta.url));
const target = resolve(process.env.CARGO_TARGET_DIR || resolve(cwd, "target"));
const key = "CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS";
const cargoHome = process.env.CARGO_HOME || resolve(homedir(), ".cargo");
const env = {...process.env, [key]: [process.env[key], "--remap-path-prefix="+cargoHome+"=/cargo",
	"--remap-path-prefix="+resolve(cwd,"../..")+"=/project"].filter(Boolean).join(" ")};
for (const feature of ["java","mysql","cos","iconfont","doc"]) {
	execFileSync("cargo", ["build","--locked","--release","--target-dir",target,
		"--target","wasm32-unknown-unknown","--features",feature], {cwd, env, stdio:"inherit"});
	copyFileSync(resolve(target,"wasm32-unknown-unknown/release/toolbox_parser.wasm"),resolve(cwd,feature+".wasm"));
	chmodSync(resolve(cwd,feature+".wasm"),0o644);
}
