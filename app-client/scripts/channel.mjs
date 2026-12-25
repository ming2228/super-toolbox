import {existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync} from "node:fs";
import path from "node:path";

// Web, Cargo and CEF staging paths are shared by both channels and --server.
export function lockBuild(target) {
    mkdirSync(target,{recursive:true});
    const lock = path.join(target,".toolbox-package.lock");
    try {
        writeFileSync(lock,String(process.pid),{flag:"wx"});
    } catch (error) {
        if (error.code !== "EEXIST") throw error;
        throw Error("Another build owns "+lock+". If it was interrupted, check its PID before removing the lock.");
    }
    return () => unlinkSync(lock);
}

function nextBuild(dir, version, counter) {
    let last = existsSync(counter) ? Number(readFileSync(counter,"utf8")) : 0;
    const prefix = "Super-Toolbox-Debug-"+version+"-";
    // Recover the sequence if publication succeeded but the counter write failed.
    for (const platform of ["macOS","Windows"]) {
        const root = path.join(dir,platform);
        if (!existsSync(root)) continue;
        for (const arch of readdirSync(root,{withFileTypes:true})) {
            if (!arch.isDirectory()) continue;
            for (const file of readdirSync(path.join(root,arch.name))) {
                if (!file.startsWith(prefix)) continue;
                const match = /^(\d+)-(?:macOS-.+\.dmg|Windows-.+-setup\.exe)$/.exec(file.slice(prefix.length));
                if (match) last = Math.max(last, Number(match[1]));
            }
        }
    }
    return last+1;
}

export function buildChannel(desktop, args) {
    if (args.includes("--debug") && args.includes("--release")) throw Error("Choose one build channel");
    const debug = !args.includes("--release");
    const options = args.filter(arg => !["--debug","--release"].includes(arg));
    const config = JSON.parse(readFileSync(path.join(desktop,"src-tauri/tauri.conf.json"),"utf8"));
    const {version} = config;
    if (!/^\d+\.\d+\.\d+$/.test(version) || version.split(".").some(v => Number(v)>65535))
        throw Error("Expected a numeric desktop version");
    const outputDir = path.join(desktop,debug?"debug":"release");
    const counter = path.join(outputDir,version+".build");
    const build = debug ? nextBuild(outputDir,version,counter) : 0;
    if (debug && (!Number.isInteger(build) || build<1 || build>65535)) throw Error("Invalid debug build counter");
    return {
        debug, version, build, options, outputDir, counter,
        productName: config.productName + (debug ? " Debug" : ""),
        identifier: config.identifier + (debug ? ".debug" : ""),
        displayVersion: debug ? version+"-debug."+build : version,
        filePrefix: debug ? "Super-Toolbox-Debug-"+version+"-"+String(build).padStart(3,"0") : "Super-Toolbox-"+version,
        iconDir: path.join(desktop,"src-tauri",debug?"gen/debug-icons":"icons")
    };
}

// Only advance after the installer is complete. A failed build may be retried.
export function recordBuild(channel) {
    if (!channel.debug) return;
    mkdirSync(channel.outputDir,{recursive:true});
    writeFileSync(channel.counter+".tmp",String(channel.build)+"\n");
    renameSync(channel.counter+".tmp",channel.counter);
}

export function bundleConfig(channel) {
    const {productName,identifier,debug,build} = channel;
    const bundle = debug ? {
        icon:["icns","ico","png"].map(ext=>"gen/debug-icons/icon."+ext),
        macOS:{bundleVersion:String(build)}
    } : {};
    return {productName,identifier,bundle};
}

export async function debugIcon(desktop, channel) {
    const {default: sharp} = await import("sharp");
    mkdirSync(channel.iconDir,{recursive:true});
    const source = path.join(desktop,"src-tauri/icons/icon.png");
    const file = path.join(channel.iconDir,"badge.png");
    const badge = Buffer.from(`<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">
      <rect x="147" y="354" width="347" height="122" rx="36" fill="#ffbb38" stroke="#35240a" stroke-width="8"/>
      <text x="320" y="444" font-size="80" text-anchor="middle" font-weight="bold" font-family="sans-serif" fill="#251708">DEBUG</text></svg>`);
    await sharp(source).resize(512,512).composite([{input:badge}]).png().toFile(file);
    return file;
}
