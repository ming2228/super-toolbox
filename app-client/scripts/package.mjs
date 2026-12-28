import {execFileSync} from "node:child_process";
import {cpSync, existsSync, mkdirSync, readFileSync, rmSync} from "node:fs";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {cleanBuild, defaultBundles, publishMac, snapshotMac} from "./artifacts.mjs";
import {buildChannel, bundleConfig, debugIcon, lockBuild, recordBuild} from "./channel.mjs";
import {buildWindowsInstaller} from "./windows.mjs";
import {prepareOcr} from "./ocr-models.mjs";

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
process.once("exit",lockBuild(target));
delete process.env.SUPER_TOOLBOX_DEBUG_BUILD;
delete process.env.SUPER_TOOLBOX_DISPLAY_VERSION;
delete process.env.SUPER_TOOLBOX_PRODUCT_NAME;
run(root, "cargo", "build", "--manifest-path", "rust-server/Cargo.toml", "--bin", "super-toolbox-server", "--release", "--locked");
pnpm(root, "run", "build");
mkdirSync(output, {recursive:true});
run(root, process.execPath, "rust-server/scripts/build.mjs", path.join(output, "http.js"));
run(root, process.execPath, "rust-server/scripts/build-mcp.mjs", path.join(output, "mcp-runtime.cjs"));
cpSync(path.join(root,"rust-server","target","release",exe), path.join(output,exe));
rmSync(path.join(output,"web"), {recursive:true,force:true});
cpSync(path.join(desktop,"dist"),path.join(output,"web"),{recursive:true});
console.log("Server:",output);
if (!process.argv.includes("--server")) {
    // Cargo links the same service library into the CEF executable.
    const channel = buildChannel(desktop, process.argv.slice(2));
    const {options,debug} = channel;
    const standard = !options.some(arg=>["--bundles","-b","--no-bundle"].includes(arg) || arg.startsWith("--bundles="));
    const triple = options.find(arg=>arg.startsWith("--target="))?.slice(9) ??
        (options.includes("--target") ? options[options.indexOf("--target")+1] : undefined);
    const artifacts = triple ? path.join(target,triple) : target;
    if (standard) options.push(...defaultBundles(process.platform));
    const config = bundleConfig(channel);
    console.log("Desktop:", channel.productName, channel.displayVersion);
    process.env.SUPER_TOOLBOX_DISPLAY_VERSION = channel.displayVersion;
    process.env.SUPER_TOOLBOX_PRODUCT_NAME = channel.productName;
    if (debug) {
        process.env.SUPER_TOOLBOX_DEBUG_BUILD = String(channel.build);
        process.env.CARGO_PROFILE_RELEASE_STRIP = "none";
        process.env.CARGO_PROFILE_RELEASE_DEBUG = "line-tables-only";
        options.push("--features","debug-channel");
        const source = await debugIcon(desktop,channel);
        pnpm(desktop,"exec","tauri","icon",source,"--output",channel.iconDir);
    }
    await prepareOcr(desktop);
    config.bundle.resources = {"gen/ocr/":"ocr/"};
    if(existsSync(media)){
        config.bundle.resources[path.resolve(media)] = "media/"+mediaName;
    }else console.warn("No FFmpeg resource. Media conversion will require a system installation.");
    options.push("--config",JSON.stringify(config));
    const before = process.platform === "darwin" ? snapshotMac(artifacts) : null;
    pnpm(desktop,"exec","tauri","build", ...options);
    if (standard && process.platform === "win32") {
        buildWindowsInstaller(desktop,artifacts,media,channel);
        recordBuild(channel);
    }
    if (before) {
        if (publishMac(artifacts,channel.outputDir,keepCache,{before,custom:!standard,channel})) recordBuild(channel);
    } else if (standard && !keepCache) cleanBuild(artifacts);
}
