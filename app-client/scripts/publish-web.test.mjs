import test from "node:test";
import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {publishWeb} from "./publish-web.mjs";

test("publish keeps the previous build across identical rebuilds and switches index last", t => {
    const dir = mkdtempSync(join(tmpdir(), "web-publish-"));
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    const web = join(dir, "web");
    function build(version) {
        const source = join(dir, version);
        mkdirSync(join(source, "bundled"), {recursive:true});
        writeFileSync(join(source, "bundled", "page-" + version + ".js"), version);
        writeFileSync(join(source, "index.html"), version);
        return source;
    }
    const first = join(web, "bundled", "page-aaaaaaaa.js");
    const second = build("bbbbbbbb");
    publishWeb(build("aaaaaaaa"), web);
    publishWeb(second, web);
    publishWeb(second, web);
    assert.equal(readFileSync(first, "utf8"), "aaaaaaaa");
    const broken = build("dddddddd");
    rmSync(join(broken, "index.html"));
    assert.throws(() => publishWeb(broken, web));
    assert.equal(readFileSync(join(web, "index.html"), "utf8"), "bbbbbbbb");
    publishWeb(build("cccccccc"), web);
    assert.equal(existsSync(first), false);
    assert.ok(existsSync(join(web, "bundled", "page-bbbbbbbb.js")));
    assert.ok(existsSync(join(web, "bundled", "page-cccccccc.js")));
});
