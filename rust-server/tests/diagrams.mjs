import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {startStandalone} from "./standalone.mjs";

test("脑图和流程图新建、保存以及导入时补全 ID", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "toolbox-diagrams-"));
    let service;
    t.after(async () => {
        if (service && service.exitCode === null && !service.signalCode) {
            const exited = once(service, "exit");
            service.kill();
            await exited;
        }
        await rm(dir, {recursive: true, force: true});
    });
    const app = await startStandalone(dir);
    service = app.service;
    const {base, request} = app;

    async function api(path, method = "GET", body, expected = 200) {
        const response = await request(base + "/mindMap/" + path, {
            method, headers: {"content-type": "application/json"}, body: JSON.stringify(body)
        });
        const data = await response.json();
        assert.equal(data.code, expected, data.message);
        return data.result;
    }

    const mind = await api("documents", "POST", {kind: "mind-map"});
    const flow = await api("documents", "POST", {kind: "flowchart"});
    assert.equal(mind.name, "脑图-untitled-1");
    assert.equal(flow.name, "流程图-untitled-1");
    for (const doc of [mind, flow]) {
        const path = "documents/" + doc.id;
        const saved = await api(path, "PUT", {revision: doc.revision, name: doc.kind});
        assert.equal(saved.name, doc.kind);
        assert.deepEqual(await api(path), saved);
    }

    const header = {format: "node-tools.diagram", version: 1, name: "导入"};
    const tree = await api("import", "POST", {...header, kind: "mind-map",
        nodes: [{title: "主题", parentId: null, comments: [{text: "备注"}]}]});
    const graph = await api("import", "POST", {...header, kind: "flowchart",
        nodes: [{id: "a", title: "开始", position: {x: 0, y: 0}}, {id: "b", title: "结束", position: {x: 100, y: 0}}],
        edges: [{source: "a", target: "b"}]});
    const ids = [mind.id, mind.topics[0].id, flow.id, flow.flow.nodes[0].id, tree.id,
        tree.topics[0].id, tree.topics[0].comments[0].id, graph.id, graph.flow.edges[0].id];
    for (const id of ids) assert.match(id, /^\d+$/);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal((await api("documents")).length, 4);

    const path = "documents/" + mind.id;
    const draft = [...mind.topics, {id:"a", parentId:mind.topics[0].id, label:"新增"}];
    const receipt = await api(path+"?ack=1","PUT",{revision:2,topics:draft});
    assert.equal(receipt.splice,true);
    assert.equal(receipt.revision,3);
    assert.ok(!("topics" in receipt));
    const rename = {topics:{start:1,remove:1,insert:[{...draft[1],label:" 改名 "}]}};
    await api(path+"?ack=1","PUT",{revision:2,splice:rename},409);
    await api(path+"?ack=1","PUT",{revision:3,splice:{topics:{start:2,remove:1,insert:[]}}},400);
    await api(path+"?ack=1","PUT",{revision:3,splice:{topics:{start:0,remove:1,insert:[]}}},400);
    const normalized = await api(path+"?ack=1","PUT",{revision:3,splice:rename});
    assert.equal(normalized.topics[1].label,"改名");
    assert.deepEqual(await api(path),normalized);

    const route = "documents/" + graph.id;
    const remove = {start:0,remove:1,insert:[]};
    await api(route+"?ack=1","PUT",{revision:1,splice:{nodes:remove}},400);
    const ack = await api(route+"?ack=1","PUT",{revision:1,splice:{nodes:remove,edges:remove}});
    assert.equal(ack.splice,true);
    assert.equal(ack.flow,undefined);
    assert.deepEqual((await api(route)).flow,{nodes:[graph.flow.nodes[1]],edges:[]});
});
