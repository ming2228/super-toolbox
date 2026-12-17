import {existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync} from "node:fs";
import path from "node:path";

// Only touch our own Cargo output. The standalone package can contain live SQLite data.
function ownedDirectory(root, ...parts) {
    let dir = root;
    for (const part of parts) {
        dir = path.join(dir, part);
        if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return false;
    }
    return true;
}

export function cleanBuild(target) {
    if (!ownedDirectory(target) || lstatSync(target).isSymbolicLink() ||
        !existsSync(path.join(target, "CACHEDIR.TAG"))) return;
    for (const parts of [["release","build"], ["release","deps"], ["release",".fingerprint"],
        ["release","incremental"], ["tauri-cef-helper"]]) {
        if (ownedDirectory(target, ...parts)) rmSync(path.join(target, ...parts), {recursive:true});
    }
}

export function publishMac(target, destination, keepCache) {
    const parts = ["release","bundle","dmg"];
    if (lstatSync(target).isSymbolicLink() || !ownedDirectory(target, ...parts)) {
        throw Error("Missing Cargo DMG directory. Build files retained.");
    }
    const dir = path.join(target, ...parts);
    const packages = readdirSync(dir).filter(name => /^Node Tools_.*\.dmg$/.test(name));
    if (packages.length !== 1) throw Error("Expected one Node Tools DMG. Build files retained.");
    const [name] = packages;
    const src = path.join(dir, name);
    const stat = lstatSync(src);
    if (!stat.isFile() || !stat.size) throw Error("Invalid DMG. Build files retained.");
    mkdirSync(destination, {recursive:true});
    // Atomic replacement leaves the last installer intact if the build fails.
    const dest = path.join(destination, name);
    renameSync(src, dest);
    console.log("Installer:", dest);
    if (ownedDirectory(target, "release","bundle","macos","Node Tools.app")) {
        rmSync(path.join(target,"release","bundle","macos","Node Tools.app"), {recursive:true});
    }
    if (!keepCache) cleanBuild(target);
}
