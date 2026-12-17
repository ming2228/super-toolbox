import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {test} from "node:test";
import {cleanBuild, publishMac} from "./artifacts.mjs";

const name = "Node Tools_0.1.0_aarch64.dmg";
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
    const app = file("release/bundle/macos/Node Tools.app/Contents/example", "app");
    const data = file("package/data/.sqlite/app-store.db", "fixture");
    const old = file("../release/" + name, "previous");
    return {target, dest, file, cache, app, data, old};
}

test("publish installer before cleaning generated files and preserve data", t => {
    const {target, dest, file, cache, app, data, old} = fixture(t);
    file("release/bundle/dmg/" + name, "next");
    publishMac(target, dest, false);
    assert.equal(readFileSync(old,"utf8"), "next");
    assert.equal(readFileSync(data,"utf8"), "fixture");
    assert.ok(!existsSync(app) && !existsSync(cache));
});

test("failed build keeps installer and build cache, opt-out retains compiler files", t => {
    const {target, dest, file, cache, app, old} = fixture(t);
    file("release/bundle/dmg/" + name, "");
    assert.throws(() => publishMac(target, dest, false));
    assert.equal(readFileSync(old, "utf8"), "previous");
    assert.ok(existsSync(cache) && existsSync(app));
    file("release/bundle/dmg/" + name, "new");
    publishMac(target, dest, true);
    assert.ok(existsSync(cache));
});

test("cleanup does not traverse a symlink to a different directory", t => {
    const {target, data} = fixture(t);
    symlinkSync(path.dirname(data), path.join(target, "release/deps"), "junction");
    cleanBuild(target);
    assert.ok(existsSync(data));
});
