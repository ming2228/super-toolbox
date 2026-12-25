import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {linkSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync} from "node:fs";
import path from "node:path";

export function defaultBundles(platform) {
    if (platform === "win32") return ["--no-bundle"];
    if (platform === "darwin") return ["--bundles", "dmg"];
    return [];
}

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

const installer = /^Super Toolbox(?: Debug)?_\d+\.\d+\.\d+(?:[-+][\w.+-]+)?_(?:aarch64|x64|x86_64|universal)\.dmg$/;

function installers(dir) {
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return [];
    return readdirSync(dir, {withFileTypes:true})
        .filter(entry => entry.isFile() && installer.test(entry.name))
        .map(entry => path.join(dir, entry.name));
}

export function snapshotMac(target) {
    const parts = ["release","bundle","dmg"];
    if (!ownedDirectory(target, ...parts)) return new Map();
    return new Map(installers(path.join(target, ...parts)).map(file => {
        const stat = lstatSync(file, {bigint:true});
        return [file, [stat.ino, stat.ctimeNs, stat.size].join(":")];
    }));
}

const mac = {
    verify: file => execFileSync("/usr/bin/hdiutil", ["verify", file]),
    trash: file => execFileSync("/usr/bin/trash", [file])
};

export function publishMac(target, destination, keepCache, {
    before = new Map(), custom = false, channel, verify = mac.verify, trash = mac.trash
} = {}) {
    const after = snapshotMac(target);
    const fresh = [...after.keys()].filter(file => before.get(file) !== after.get(file));
    if (!fresh.length && custom) return false;
    if (fresh.length !== 1) throw Error("Expected one new Super Toolbox DMG. Build files retained.");
    const [src] = fresh;
    if (!lstatSync(src).size) throw Error("Invalid DMG. Build files retained.");
    verify(src);
    mkdirSync(destination, {recursive:true});
    if (!lstatSync(destination).isDirectory()) throw Error("Invalid release directory.");
    let name = path.basename(src);
    if (channel) {
        if (!name.startsWith(channel.productName + "_" + channel.version + "_")) throw Error("Wrong DMG channel or version: " + name);
        const arch = name.endsWith("_aarch64.dmg") ? "ARM64" : name.endsWith("_universal.dmg") ? "Universal" : "Intel";
        destination = path.join(destination, "macOS", arch);
        mkdirSync(destination, {recursive:true});
        name = channel.filePrefix + "-macOS-" + arch + ".dmg";
    }
    const dest = path.join(destination, name);
    const previous = channel ? [] : [...after.keys(), ...installers(destination), ...installers(path.join(destination,"previous"))]
        .filter(file => file !== src && file !== dest);
    // Preserve same-version rebuilds in the Trash too, without a gap at the release path.
    if (existsSync(dest)) {
        if (channel?.debug) throw Error("Debug installer already exists: " + dest);
        if (!lstatSync(dest).isFile()) throw Error("Invalid installer destination.");
        const backup = dest.slice(0,-4) + "-previous-" + randomUUID() + ".dmg";
        linkSync(dest, backup);
        previous.push(backup);
    }
    renameSync(src, dest);
    console.log("Installer:", dest);
    for (const file of previous) {
        trash(file);
        console.log("Moved to Trash:", file);
    }
    if (custom) return true;
    const app = (channel?.productName ?? "Super Toolbox") + ".app";
    if (ownedDirectory(target, "release","bundle","macos",app)) {
        rmSync(path.join(target,"release","bundle","macos",app), {recursive:true});
    }
    if (!keepCache) cleanBuild(target);
    return true;
}
