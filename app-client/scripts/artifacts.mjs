import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {linkSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync} from "node:fs";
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

// Only prune completed, standard packages alongside the newly published file.
// Compare version numbers rather than timestamps so a rollback keeps newer builds.
export function pruneOlderInstallers(published) {
    const dir = path.dirname(published);
    const arch = path.basename(dir);
    const platform = path.basename(path.dirname(dir));
    const root = path.dirname(path.dirname(dir));
    const debug = path.basename(root) === "debug";
    if (!debug && path.basename(root) !== "release") return;
    const suffix = platform === "Windows" && ["x64","arm64"].includes(arch) ? "-Windows-"+arch+"-setup.exe" :
        platform === "macOS" && ["ARM64","Intel","Universal"].includes(arch) ? "-macOS-"+arch+".dmg" : null;
    if (!suffix) return;
    const pattern = debug ? /^Super-Toolbox-Debug-(\d+)\.(\d+)\.(\d+)-(\d{3,5})$/ :
        /^Super-Toolbox-(\d+)\.(\d+)\.(\d+)$/;
    function version(name) {
        if (!name.endsWith(suffix)) return;
        return pattern.exec(name.slice(0,-suffix.length))?.slice(1).map(Number);
    }
    const current = version(path.basename(published));
    if (!current || !ownedDirectory(path.dirname(root),path.basename(root),platform,arch)) return;
    const stat = lstatSync(published);
    if (!stat.isFile() || !stat.size) return;
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
        if (!entry.isFile()) continue;
        const other = version(entry.name);
        if (!other) continue;
        const i = other.findIndex((value,index) => value !== current[index]);
        if (i < 0 || other[i] >= current[i]) continue;
        const file = path.join(dir,entry.name);
        try {
            unlinkSync(file);
            console.log("Removed old installer:", file);
        } catch (error) {
            console.warn("Could not remove old installer:", file, error.message);
        }
    }
}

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
    // Legacy exports without a channel still use the Trash. Standard releases
    // replace the same file atomically, without retaining a second copy.
    if (existsSync(dest)) {
        if (channel?.debug) throw Error("Debug installer already exists: " + dest);
        if (!lstatSync(dest).isFile()) throw Error("Invalid installer destination.");
        if (!channel) {
            const backup = dest.slice(0,-4) + "-previous-" + randomUUID() + ".dmg";
            linkSync(dest, backup);
            previous.push(backup);
        }
    }
    renameSync(src, dest);
    console.log("Installer:", dest);
    if (channel) pruneOlderInstallers(dest);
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
