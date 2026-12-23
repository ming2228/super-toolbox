import {execFileSync} from "node:child_process";
import {cpSync, existsSync, mkdirSync, readFileSync, rmSync} from "node:fs";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {cleanBuild, defaultBundles, publishMac, snapshotMac} from "./artifacts.mjs";
import {buildWindowsInstaller} from "./windows.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const desktop = path.join(root, "app-client");
const target = path.join(root, "rust-server", "target");
const output = path.join(target, "package");
process.env.CARGO_TARGET_DIR = target;
process.env.CEF_PATH ||= path.join(desktop, ".cef");
// Keep the same macOS signing identity across local builds without committing personal details.
if (process.platform === "darwin" && !process.argv.includes("--server")) {
    const identityFile = path.join(desktop, ".macos-signing-identity");
    if (existsSync(identityFile)) {
        const identity = readFileSync(identityFile, "utf8").trim();
        if (!/^[a-f0-9]{40}$/i.test(identity)) throw Error("Invalid macOS signing identity fingerprint");
        process.env.APPLE_SIGNING_IDENTITY = identity;
    }
}
const keepCache = (process.env.SUPER_TOOLBOX_KEEP_BUILD ?? process.env.NODE_TOOLS_KEEP_BUILD) === "1";
const mediaName=process.platform==="win32"?"ffmpeg.exe":"ffmpeg";
const media=(process.env.SUPER_TOOLBOX_FFMPEG ?? process.env.NODE_TOOLS_FFMPEG) || path.join(root,"node_modules","ffmpeg-static",mediaName);
const exe = process.platform === "win32" ? "super-toolbox-server.exe" : "super-toolbox-server";
function run(cwd, command, ...args) {
    execFileSync(command, args, {cwd, stdio:"inherit"});
}
function pnpm(cwd, ...args) {
    const cli = process.env.npm_execpath;
    if (cli?.match(/\.[cm]?js$/)) run(cwd, process.execPath, cli, ...args);
    else run(cwd, cli || "pnpm", ...args);
}
run(root, "cargo", "build", "--manifest-path", "rust-server/Cargo.toml", "--bin", "super-toolbox-server", "--release", "--locked");
pnpm(root, "run", "build");
mkdirSync(output, {recursive:true});
run(root, process.execPath, "rust-server/scripts/build.mjs", path.join(output, "http.js"));
cpSync(path.join(root,"rust-server","target","release",exe), path.join(output,exe));
rmSync(path.join(output,"web"), {recursive:true,force:true});
cpSync(path.join(desktop,"dist"),path.join(output,"web"),{recursive:true});
console.log("Server:",output);
if (!process.argv.includes("--server")) {
    // Cargo links the same service library into the CEF executable.
    const options=process.argv.slice(2);
    const standard = options.length === 0;
    if (standard) options.push(...defaultBundles(process.platform));
    if(existsSync(media)){
        const resource=path.resolve(media);
        options.push("--config",JSON.stringify({bundle:{resources:{[resource]:"media/"+mediaName}}}));
    }else console.warn("No FFmpeg resource. Media conversion will require a system installation.");
    const before = process.platform === "darwin" ? snapshotMac(target) : null;
    pnpm(desktop,"exec","tauri","build", ...options);
    if (standard && process.platform === "win32") buildWindowsInstaller(desktop, target, media);
    if (before) {
        publishMac(target, path.join(desktop,"release"), keepCache, {before, custom:!standard});
    } else if (standard && !keepCache) cleanBuild(target);
}
