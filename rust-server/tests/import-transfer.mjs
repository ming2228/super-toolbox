import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {startStandalone} from "./standalone.mjs";
import {saveBody, uploadPages} from "../../client/src/utils/jsonTransfer.ts";

const legacy = process.env.ST_TRANSFER_LEGACY === "1";

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(),"transfer-"));
    const {service,base,request} = await startStandalone(dir);
    t.after(async () => {
        if (service.exitCode === null && !service.signalCode) {
            const done = once(service,"exit");
            service.kill();
            await done;
        }
        await rm(dir,{recursive:true,force:true});
    });
    return async (path,body,method = body ? "POST" : "GET",code = 200,measure) => {
        const input = JSON.stringify(body);
        const start = performance.now();
        const response = await request(base + path,{method,headers:{"content-type":"application/json"},body:input});
        const bytes = await response.arrayBuffer();
        const ms = performance.now() - start;
        const packet = JSON.parse(Buffer.from(bytes).toString());
        assert.equal(packet.code,code,path + " " + packet.message);
        if (measure) t.diagnostic(JSON.stringify({measure,legacy,ms,up:Buffer.byteLength(input || ""),down:bytes.byteLength}));
        return packet.result;
    };
}

test("HTTP import and shared archive commit use single-use receipts with legacy fallback",async t => {
    const api = await fixture(t);
    const zip = await readFile(new URL("./fixtures/http-legacy.zip",import.meta.url));
    const incoming = {base64:zip.toString("base64"),password:"portable-key",platform:"native"};
    const preview = await api(legacy ? "/httpClient/import/preview" : "/httpClient/import/preview?receipt=1",incoming,"POST",200,"zip-preview");
    assert.equal(!!preview.importReceipt,!legacy);
    const decisions = [
        {kind:"collection",name:"fixture",action:"create"},
        {kind:"environment",name:"local",action:"create"}
    ];
    const commit = legacy ? {...incoming,decisions} :
        {importReceipt:preview.importReceipt,password:incoming.password,platform:"native",decisions};
    await api("/httpClient/import/commit",commit,"POST",200,"zip-commit");
    assert.equal((await api("/httpClient/collections"))[0].name,"fixture");
    if (!legacy) {
        await api("/httpClient/import/commit",commit,"POST",410);
        const again = await api("/httpClient/import/preview?receipt=1",incoming);
        await api("/httpClient/import/cancel",{importReceipt:again.importReceipt});
        await api("/httpClient/import/commit",{...commit,importReceipt:again.importReceipt},"POST",410);
    }
    const raw = JSON.stringify(Array.from({length:4000},() => randomUUID()));
    await api("/jsonEditor/files",{id:"fixture",name:"fixture",json_text:raw});
    const shareKey = randomUUID();
    const envelope = await api("/dataShare/export",{categories:["json"],shareKey,confirmShareKey:shareKey});
    const share = await api(legacy ? "/dataShare/preview" : "/dataShare/preview?receipt=1",{envelope,shareKey},"POST",200,"share-preview");
    assert.equal(!!share.importReceipt,!legacy);
    const payload = {shareKey,...legacy ? {envelope} : {importReceipt:share.importReceipt},
        decisions:share.items.map(({kind,sourceId}) => ({kind,sourceId,action:"rename",suffix:"copy"}))};
    await api("/dataShare/commit",payload,"POST",200,"share-commit");
    const copy = (await api("/jsonEditor/files")).find(row => row.id !== "fixture");
    assert.equal((await api("/jsonEditor/files/"+copy.id)).json_text,raw);
    if (!legacy) await api("/dataShare/commit",payload,"POST",410);
});

test("JSON ack, exact delta, stale guard and legacy fallback",async t => {
    const api = await fixture(t);
    const json_text = " ".repeat(1024 * 1024) + '["😄",9007199254740993]\r\n';
    const file = "/jsonEditor/files/fixture";
    const created = await api("/jsonEditor/files",{id:"fixture",name:"fixture",json_text,ack:legacy ? undefined : true},"POST",200,"json-create");
    assert.equal("json_text" in created,legacy);
    const read = await api(legacy ? file : file+"?version=1");
    assert.equal(!!read.textVersion,!legacy);
    const content = json_text.replace("😄","😸");
    const body = {...saveBody(content,{content:read.json_text,textVersion:read.textVersion}),ack:legacy ? undefined : true};
    const saved = await api(file,body,"PUT",200,"json-save");
    assert.equal("json_text" in saved,legacy);
    if (!legacy) {
        assert.notEqual(saved.textVersion,read.textVersion);
        await api(file,body,"PUT",409);
        await api(file,{json_text:"stale",textVersion:read.textVersion},"PUT",409);
    }
    assert.equal((await api(file)).json_text,content);
    assert.equal((await api(file,{json_text:"legacy"},"PUT")).json_text,"legacy");
});

test("paged imports publish all pages in order and drain cancelled writes",async t => {
    const api = await fixture(t);
    const lanes = legacy ? 1 : 3;
    const text = i => JSON.stringify(i + "😄".repeat(25000));
    const parts = 12;
    const bytes = Buffer.byteLength("[" + Array.from({length:parts},(_,i) => text(i)).join(",") + "]");
    for (const cancel of [false,true]) {
        const dir = "/jsonEditor/large/" + randomUUID();
        const controller = new AbortController();
        const start = performance.now();
        const pending = uploadPages(parts,lanes,controller.signal,async i => {
            await api(dir + "/chunks/" + i, {text:text(i)}, "PUT");
            if (cancel && i === 0) controller.abort(new Error("cancelled"));
        },() => {});
        const finish = {name:"paged",array:true,object:false,parts,bytes};
        if (cancel) {
            await assert.rejects(pending,/cancelled/);
            await api(dir,undefined,"DELETE");
            await api(dir+"/finish",finish,"POST",409);
        } else {
            await pending;
            const saved = await api(dir+"/finish",finish);
            t.diagnostic(JSON.stringify({measure:"pages",legacy,ms:performance.now()-start,requests:parts+1}));
            assert.equal(saved.large.parts,parts);
            for (let i=0;i<parts;i++) assert.equal((await api(dir+"/chunks/"+i)).text,text(i));
        }
    }
});
