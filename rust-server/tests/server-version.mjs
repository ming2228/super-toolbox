import {test} from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {execFileSync} from "node:child_process";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {startStandalone} from "./standalone.mjs";

test("standalone CLI uses Cargo version and MCP advertises the desktop app", async t => {
    const manifest = await readFile(new URL("../Cargo.toml", import.meta.url), "utf8");
    const version = manifest.match(/^version\s*=\s*"([^"]+)"/m)[1];
    const dir = await mkdtemp(join(tmpdir(), "super-toolbox-version-"));
    t.after(() => rm(dir, {recursive:true, force:true}));
    const {service, base, request} = await startStandalone(dir);
    t.after(async () => {
        if (service.exitCode !== null || service.signalCode !== null) return;
        const exit = once(service, "exit");
        service.kill();
        await exit;
    });
    assert.equal(execFileSync(service.spawnfile, ["--version"], {encoding:"utf8", timeout:5000}).trim(),
        "super-toolbox-server " + version);
    const key = await request(base+"/mcpSettings/keys", {
        method:"POST", headers:{"content-type":"application/json","x-node-tools-mcp-settings":"1"},
        body:JSON.stringify({name:"fixture",permissions:["strings"]})
    });
    const {token} = (await key.json()).result;
    const app = JSON.parse(await readFile(new URL("../../app-client/src-tauri/tauri.conf.json", import.meta.url), "utf8"));
    for (const requested of ["2025-11-25", "2025-06-18", "2025-03-26", "unknown"]) {
        const rpc = await fetch(base+"/mcp", {
            method:"POST", headers:{"content-type":"application/json", authorization:"Bearer "+token},
            body:JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:requested}})
        });
        const {result} = await rpc.json();
        assert.deepEqual(result.serverInfo, {name:app.productName, version:app.version});
        assert.equal(result.protocolVersion, requested === "unknown" ? "2025-11-25" : requested);
    }
});
