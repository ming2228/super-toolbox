// Optional integration test. Point SUPER_TOOLBOX_TEST_AI at a local installation
// containing hy18, ocr and a compatible runtime. Only cloned files are used.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {constants, mkdir, cp, mkdtemp, rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import test from "node:test";
import {startStandalone} from "./standalone.mjs";

const source = process.env.SUPER_TOOLBOX_TEST_AI;
test("independent model workers, scoped cancellation and batch protection", {skip:!source, timeout:180000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), "ai-concurrency-"));
    // Stall the download at a loopback proxy. Never fetch a model over the network.
    const sockets = new Set();
    const proxy = createServer(s => { sockets.add(s); s.on("error",()=>{}); });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    let service;
    t.after(async () => {
        if (service && service.exitCode === null) {
            const done = once(service,"exit");
            service.kill();
            await done;
        }
        proxy.close();
        for (const s of sockets) s.destroy();
        await rm(dir, {recursive:true, force:true, maxRetries:3});
    });
    const url = "http://127.0.0.1:" + proxy.address().port;
    const {base, request, service:child} = await startStandalone(dir, {env:{
        ...process.env, HTTPS_PROXY:url, https_proxy:url, NO_PROXY:"127.0.0.1", no_proxy:"127.0.0.1"
    }});
    service = child;
    const ai = async (action, id, extra={}, code=200) => {
        const result = await (await request(base + "/ai", {
            method:"POST", headers:{"content-type":"application/json"},
            body:JSON.stringify({action, id, ...extra})
        })).json();
        assert.equal(result.code, code, action + " " + id + ": " + result.message);
        return result.result;
    };
    const wait = async predicate => {
        for (let i=0; i<150; ++i) {
            const status = await ai("status");
            if (predicate(status)) return status;
            await delay(100);
        }
        assert.fail("Timed out waiting for " + predicate + JSON.stringify(await ai("status")));
    };
    const path = join(dir,"dependencies");
    await mkdir(path);
    const env = async data => (await request(base + "/projectRunner/environment", {
        method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(data)
    })).json();
    const plan = await env({action:"previewStorage",path});
    assert.equal(plan.code,200,plan.message);
    const saved = await env({action:"saveStorage",path,migrate:false,revision:plan.result.revision});
    assert.equal(saved.code,200,saved.message);
    const root = (await ai("status")).path;
    assert.ok(root.startsWith(dir + "/") || root.startsWith("/private" + dir + "/"));
    await ai("download","hy7");
    await ai("download","hy18");
    await wait(s => s.jobs.filter(j => !j.error).length === 2);
    await ai("cancel","hy18",{scope:"download"});
    await wait(s => s.jobs.find(j => j.id==="hy18")?.error && !s.jobs.find(j => j.id==="hy7").error);
    await ai("cancel","hy7",{scope:"download"});
    await wait(s => s.jobs.some(j => j.id==="hy7" && j.error));
    await mkdir(join(root,"models"),{recursive:true});
    for (const path of ["runtimes", "models/hy18", "models/ocr"]) {
        if (process.platform === "darwin") execFileSync("/bin/cp",["-cR",join(source,path)+"/",join(root,path)]);
        else await cp(join(source,path),join(root,path),{recursive:true,mode:constants.COPYFILE_FICLONE_FORCE});
    }
    const devices = await ai("devices");
    t.diagnostic(JSON.stringify(devices));
    await ai("settings",undefined,{idleSeconds:10,device:process.env.SUPER_TOOLBOX_TEST_DEVICE || "auto"});
    await ai("download","hy7");
    await ai("download","hy7",{},400);
    await ai("cancel","hy7",{scope:"inference"});
    await wait(s => s.jobs.some(j => j.id==="hy7" && !j.error && j.file==="model.gguf"));
    await Promise.all(["hy18","ocr"].map(id=>ai("load",id)));
    const loaded = await ai("status");
    assert.equal(loaded.runtimes.length,2);
    assert.ok(loaded.jobs.some(j=>j.id==="hy7" && !j.error));
    t.diagnostic(JSON.stringify(loaded.runtimes));
    await ai("cancel","hy7",{scope:"download"});
    const batch = {batchId:"two-pages"};
    await ai("beginBatch","ocr",batch);
    await ai("unload","ocr",{},400);
    await ai("remove","ocr",{},400);
    const translate = {text:"Good morning!",target:"中文"};
    const tasks = [ai("translate","hy18",translate)];
    if (process.env.SUPER_TOOLBOX_TEST_IMAGE) {
        tasks.push(ai("ocr","ocr",{...batch, mode:"text",image:process.env.SUPER_TOOLBOX_TEST_IMAGE}));
    }
    const results = await Promise.all(tasks);
    for (const r of results) assert.ok(r.text.trim().length);
    t.diagnostic(JSON.stringify(results.map(r => r.text.slice(0,40))));
    const after = await wait(s => s.runtimes.length === 1);
    assert.equal(after.runtimes[0].id,"ocr");
    assert.ok(after.runtimes[0].batch);
    assert.ok(after.runtimes[0].device, "OCR worker must stay resident between pages");
    await ai("endBatch","ocr",batch);
    await ai("unload","ocr");
    assert.deepEqual((await ai("status")).runtimes,[]);
});
