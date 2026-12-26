import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {test} from "node:test";
import {cleanBuild, defaultBundles, pruneOlderInstallers, publishMac, snapshotMac} from "./artifacts.mjs";
import {removalList} from "./windows.mjs";

test("default desktop installer formats", () => {
    assert.deepEqual(defaultBundles("win32"), ["--no-bundle"]);
    assert.deepEqual(defaultBundles("darwin"), ["--bundles", "dmg"]);
    assert.deepEqual(defaultBundles("linux"), []);
});

const name = "Super Toolbox_0.1.0_aarch64.dmg";
function fixture(t) {
    const root = mkdtempSync(path.join(tmpdir(), "nt-artifacts-"));
    t.after(() => rmSync(root, {recursive:true, force:true}));
    const target = path.join(root, "target");
    const dest = path.join(root, "release");
    const file = (key, text) => {
        const full = path.join(target, key);
        mkdirSync(path.dirname(full), {recursive:true});
        writeFileSync(full, text);
        return full;
    };
    file("CACHEDIR.TAG", "test");
    const cache = file("release/build/example", "object");
    const app = file("release/bundle/macos/Super Toolbox.app/Contents/example", "app");
    const data = file("package/data/app-store.db", "fixture");
    const old = file("../release/" + name, "previous");
    const trashed = [];
    const ops = {
        verify: file => assert.equal(readFileSync(file,"utf8").length > 0,true),
        trash: file => { trashed.push(readFileSync(file,"utf8")); rmSync(file); }
    };
    return {target, dest, file, cache, app, data, old, trashed, ops};
}

test("publish installer before cleaning generated files and preserve data", t => {
    const {target, dest, file, cache, app, data, old, trashed, ops} = fixture(t);
    file("release/bundle/dmg/" + name, "next");
    publishMac(target, dest, false, ops);
    assert.deepEqual(trashed, ["previous"]);
    assert.equal(readFileSync(old,"utf8"), "next");
    assert.equal(readFileSync(data,"utf8"), "fixture");
    assert.ok(!existsSync(app) && !existsSync(cache));
});

test("failed build keeps installer and build cache, opt-out retains compiler files", t => {
    const {target, dest, file, cache, app, old, ops} = fixture(t);
    file("release/bundle/dmg/" + name, "");
    assert.throws(() => publishMac(target, dest, false));
    assert.equal(readFileSync(old, "utf8"), "previous");
    assert.ok(existsSync(cache) && existsSync(app));
    file("release/bundle/dmg/" + name, "new");
    publishMac(target, dest, true, ops);
    assert.ok(existsSync(cache));
});

test("cleanup does not traverse a symlink to a different directory", t => {
    const {target, data} = fixture(t);
    symlinkSync(path.dirname(data), path.join(target, "release/deps"), "junction");
    cleanBuild(target);
    assert.ok(existsSync(data));
});

test("custom bundles publish only a fresh DMG and retire only Super Toolbox packages", t => {
    const {target, dest, file, app, cache, old, ops, trashed} = fixture(t);
    const stale = file("release/bundle/dmg/"+name,"stale");
    const archived = file("../release/previous/"+name,"archive");
    const legacy = file("../release/Node Tools_0.1.0_aarch64.dmg","legacy");
    const other = file("../release/Other_1.0.0_aarch64.dmg","other");
    const options = {...ops, before:snapshotMac(target), custom:true};
    publishMac(target,dest,false,options);
    assert.deepEqual(trashed,[]);
    const next = name.replace("0.1.0","0.1.1");
    file("release/bundle/dmg/"+next,"new");
    assert.throws(() => publishMac(target,dest,false,{...options,verify(){throw Error("invalid");}}), /invalid/);
    assert.ok([old,archived,stale].every(existsSync));
    publishMac(target,dest,false,options);
    assert.deepEqual(trashed.sort(),["archive","previous","stale"]);
    assert.ok([other,legacy,cache,app,path.join(dest,next)].every(existsSync));
});

test("Trash failure retains the old installer and never falls back to deletion", t => {
    const {target,dest,file,old,ops} = fixture(t);
    file("release/bundle/dmg/"+name.replace("0.1.0","0.1.2"),"new");
    assert.throws(() => publishMac(target,dest,false,{...ops,trash(){throw Error("denied");}}), /denied/);
    assert.equal(readFileSync(old,"utf8"),"previous");
});

test("Windows uninstall only removes packaged paths, children before directories", t => {
    const {target, file} = fixture(t);
    file("stage/web/中文 $asset.js", "test");
    const {commands, size} = removalList(path.join(target, "stage"));
    assert.equal(size, 4);
    assert.deepEqual(commands, [
        'Delete "$INSTDIR\\web\\中文 $$asset.js"',
        'RMDir "$INSTDIR\\web"'
    ]);
});

test("only lower numeric versions of standard packages in the same directory are removed", t => {
    const {file} = fixture(t);
    const dir = "../debug/Windows/x64/";
    const current = file(dir+"Super-Toolbox-Debug-0.1.10-1000-Windows-x64-setup.exe","new");
    const older = [
        file(dir+"Super-Toolbox-Debug-0.1.9-1100-Windows-x64-setup.exe","old"),
        file(dir+"Super-Toolbox-Debug-0.1.10-999-Windows-x64-setup.exe","old")
    ];
    const keep = [
        current,
        file(dir+"Super-Toolbox-Debug-0.1.10-1001-Windows-x64-setup.exe","newer"),
        file(dir+"Super-Toolbox-Debug-0.2.0-001-Windows-x64-setup.exe","newer"),
        file(dir+"Super-Toolbox-0.1.9-Windows-x64-setup.exe","release"),
        file(dir+"Super-Toolbox-Debug-0.1.9-001-Windows-arm64-setup.exe","other architecture"),
        file(dir+"Super-Toolbox-Debug-0.1.9-001-Windows-x64-setup.exe.bak","backup"),
        file(dir+"Other-0.1.9-Windows-x64-setup.exe","other app"),
        file(dir+"archive/Super-Toolbox-Debug-0.1.9-001-Windows-x64-setup.exe","archive"),
        file("../debug/0.1.10.build","1000")
    ];
    pruneOlderInstallers(current);
    assert.ok(older.every(f=>!existsSync(f)));
    assert.ok(keep.every(existsSync));
});

test("empty packages and linked output directories cannot trigger cleanup", t => {
    const {file, dest} = fixture(t);
    const name = "Super-Toolbox-1.0.0-macOS-Universal.dmg";
    const old = file("../release/macOS/Universal/Super-Toolbox-0.1.0-macOS-Universal.dmg","old");
    const current = file("../release/macOS/Universal/"+name,"");
    pruneOlderInstallers(current);
    assert.ok(existsSync(old));
    writeFileSync(current,"valid");
    const alias = path.join(dest,"linked","release");
    mkdirSync(alias,{recursive:true});
    symlinkSync(path.join(dest,"macOS"),path.join(alias,"macOS"),"junction");
    pruneOlderInstallers(path.join(alias,"macOS","Universal",name));
    assert.ok(existsSync(old));
    pruneOlderInstallers(current);
    assert.ok(!existsSync(old) && existsSync(current));
});
