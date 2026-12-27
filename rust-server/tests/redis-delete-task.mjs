import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {startStandalone} from "./standalone.mjs";

// Parse one RESP command at a time, including fragmented or pipelined requests.
function parseCommand(buffer) {
    const first = buffer.indexOf("\r\n");
    if (first < 0) return;
    const count = Number(buffer.toString("ascii", 1, first));
    let offset = first + 2;
    const parts = [];
    for (let i = 0; i < count; i++) {
        const end = buffer.indexOf("\r\n", offset);
        if (end < 0) return;
        const size = Number(buffer.toString("ascii", offset + 1, end));
        if (buffer.length < end + 2 + size + 2) return;
        parts.push(buffer.toString("utf8", end + 2, end + 2 + size));
        offset = end + 2 + size + 2;
    }
    return {parts, offset};
}
const bulk = text => "$" + Buffer.byteLength(text) + "\r\n" + text + "\r\n";
const page = (cursor, keys) => "*2\r\n" + bulk(cursor) + "*" + keys.length + "\r\n" + keys.map(bulk).join("");

test("folder deletion protects reinserted keys and respects subtree exceptions and stop", {timeout:45000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), "toolbox-redis-delete-"));
    const host = "127.0.0.1";
    const renewed = "cache:重写", keep = "cache:keep", privateKey = "cache:private:keep";
    const nested = "cache:private:open:item", last = "cache:last";
    const data = new Map([renewed, keep, privateKey, nested, last].map(key => [key, "initial"]));
    const cursors = [], removed = [];
    let fallback = false;
    const byDb = new Map([[1, []], [2, []]]);
    const largeKeys = Array.from({length:100},(_,i)=>"缓存:"+i+":"+"x".repeat(600));
    function reply(socket, [command, ...args]) {
        switch (command.toUpperCase()) {
            case "CLIENT": return "+OK\r\n";
            case "SELECT": socket.db = Number(args[0]); return "+OK\r\n";
            case "PING": return "+PONG\r\n";
            case "SCAN":
                cursors.push(args[0]);
                if (args[0] === "77") return page("81",largeKeys);
                if (args[0] === "78") return Buffer.concat([Buffer.from("*2\r\n$1\r\n0\r\n*1\r\n$1\r\n"),Buffer.from([255,13,10])]);
                if (args[0] === "0") return page("37", [renewed, keep, privateKey, nested]);
                if (args[0] === "37") return page("0", [renewed, last]);
                return "-ERR unexpected cursor\r\n";
            case "UNLINK":
                if (fallback) return "-ERR unknown command 'UNLINK', with args beginning with:\r\n";
                break;
            case "DEL":
                if (!fallback) return "-ERR unexpected DEL\r\n";
                break;
            default: return "-ERR unexpected command\r\n";
        }
        if (socket.db) {
            byDb.get(socket.db).push(...args);
            return ":" + args.length + "\r\n";
        }
        let deleted = 0;
        for (const key of args) {
            removed.push(key);
            if (data.delete(key)) deleted++;
            // Recreate it before the response reaches the caller. A second delete
            // must not be issued even if the cursor later returns the same name.
            if (key === renewed) data.set(key, "rewritten");
        }
        return ":" + deleted + "\r\n";
    }
    const redis = createServer(socket => {
        let pending = Buffer.alloc(0);
        socket.on("error", () => socket.destroy());
        socket.on("data", chunk => {
            pending = Buffer.concat([pending, chunk]);
            while (pending.length) {
                const parsed = parseCommand(pending);
                if (!parsed) break;
                pending = pending.subarray(parsed.offset);
                socket.write(reply(socket, parsed.parts));
            }
        });
    });
    let service;
    t.after(async () => {
        if (service && service.exitCode === null && !service.signalCode) {
            const done = once(service, "exit");
            service.kill();
            await done;
        }
        redis.close();
        await rm(dir, {recursive:true, force:true});
    });
    redis.listen(0, host);
    await once(redis, "listening");
    const standalone = await startStandalone(dir);
    service = standalone.service;
    async function post(path, body) {
        const response = await standalone.request(standalone.base + path, {
            method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body), signal:t.signal
        });
        const packet = await response.json();
        assert.equal(packet.code, 200, path + " " + packet.message);
        assert.ok(!packet.result.error, packet.result.error);
        return packet.result;
    }
    const root = "/redis/connections";
    const {id} = await post(root, {name:"delete-test", host, port:redis.address().port});
    const task = body => post(root + "/" + id + "::db:0/keys/delete-task", body);
    const start = () => task({action:"start", filterPattern:"cache:*", folders:[
        {path:["cache"], selected:true},
        {path:["cache", "private"], selected:false},
        {path:["cache", "private", "open"], selected:true}
    ], keys:[{key:keep, selected:false}]});
    const {taskId} = await start();
    function pending() {
        const db = new DatabaseSync(join(dir,"data","temp_data.db"),{readOnly:true});
        try {
            return db.prepare("SELECT COUNT(*) AS n FROM redis_delete_seen").get().n;
        } finally {db.close();}
    }
    assert.ok(taskId);
    assert.deepEqual(removed, []);
    const first = await task({action:"step", taskId});
    assert.equal(first.done, false);
    assert.equal(first.deleted, 2);
    assert.equal(pending(),2);
    assert.equal(data.get(renewed), "rewritten");
    const result = await task({action:"step", taskId});
    assert.equal(result.done, true);
    assert.equal(result.deleted, 3);
    assert.equal(pending(),0);
    assert.ok(result.skipped >= 1);
    assert.deepEqual(cursors, ["0", "37"]);
    assert.deepEqual(removed.sort(), [renewed, nested, last].sort());
    assert.equal(data.get(renewed), "rewritten");
    assert.equal(data.get(keep), "initial");
    assert.equal(data.get(privateKey), "initial");

    // A separate task may delete the same key again. An old Redis server
    // rejects UNLINK explicitly, and stop must not scan the second page.
    fallback = true;
    removed.length = 0;
    data.set(last, "not scanned");
    data.set(nested, "new task");
    const second = await start();
    assert.notEqual(second.taskId, taskId);
    await task({action:"step", taskId:second.taskId});
    const stopped = await task({action:"stop", taskId:second.taskId});
    assert.ok(stopped.stopped && stopped.done);
    assert.deepEqual(removed.sort(), [renewed, nested].sort());
    assert.deepEqual(cursors, ["0", "37", "0"]);
    assert.equal(data.get(last), "not scanned");
    assert.equal(pending(),0);

    const keys = Array.from({length:501},(_,i) => ({key:"item:"+i,selected:true}));
    for (const {key} of keys) data.set(key,"value");
    const single = await task({action:"start",keys});
    const step = {action:"step",taskId:single.taskId};
    const mismatch = await standalone.request(standalone.base+root+"/"+id+"::db:1/keys/delete-task",{
        method:"POST", headers:{"content-type":"application/json"},body:JSON.stringify(step)
    });
    assert.equal((await mismatch.json()).code,400);
    assert.equal((await task(step)).deleted,500);
    assert.equal(pending(),500);
    assert.equal((await task(step)).deleted,501);
    assert.equal(pending(),0);
    assert.deepEqual(cursors, ["0", "37", "0"]);

    fallback = false;
    await Promise.all([1,2].map(async db => {
        const run = body => post(root+"/"+id+"::db:"+db+"/keys/delete-task",body);
        const {taskId} = await run({action:"start",prefixes:["cache:重","cache:重写","cache:la"],
            keys:[{key:renewed,selected:true}],folders:[{path:["cache","private","open"],selected:true}]});
        assert.equal((await run({action:"step",taskId})).done,false);
        const result = await run({action:"step",taskId});
        assert.equal(result.deleted,3);
        assert.equal(result.skipped,1);
        assert.deepEqual(byDb.get(db).sort(),[renewed,nested,last].sort());
    }));
    assert.equal(pending(),0);

    async function mcpClient(name, permissions) {
        const response = await standalone.request(standalone.base + "/mcpSettings/keys", {
            method:"POST", headers:{"content-type":"application/json","x-node-tools-mcp-settings":"1"},
            body:JSON.stringify({name,permissions})
        });
        const packet = await response.json();
        assert.equal(packet.code,200,packet.message);
        const {token} = packet.result;
        return async (name, args) => {
            const res = await fetch(standalone.base + "/mcp", {
                method:"POST", headers:{"content-type":"application/json",authorization:"Bearer "+token},
                body:JSON.stringify({jsonrpc:"2.0", id:1, method:"tools/call", params:{name:"redis_"+name, arguments:args}})
            });
            const {result, error} = await res.json();
            if (error || result?.isError) throw Error(error?.message ?? result.content[0].text);
            return result.structuredContent.results ?? result.structuredContent;
        };
    }
    const read = await mcpClient("scan",["redis.read"]);
    const remove = await mcpClient("remove",["redis.delete"]);
    const other = await mcpClient("other",["redis.delete"]);
    const targets = [1,2].map(db => ({connectionId:id, db}));
    const secondReader = await mcpClient("reader",["redis.read"]);
    const bad = {...targets[0],cursor:"78"};
    await assert.rejects(read("scan_keys",bad),/UTF-8/);
    assert.match((await read("scan_dbs",{targets:[bad]}))[0].error,/UTF-8/);
    let part = await read("scan_dbs",{targets:targets.map(t=>({...t,cursor:"77"}))});
    assert.equal(part.readTool,"redis_scan_read");
    await assert.rejects(secondReader("scan_read",{fileId:part.fileId,offset:part.nextOffset}));
    let encoded = part.base64;
    while(part.nextOffset){
        part=await read("scan_read",{fileId:part.fileId,offset:part.nextOffset});
        encoded+=part.base64;
    }
    assert.deepEqual(JSON.parse(Buffer.from(encoded,"base64").toString()).results,
        targets.map(t=>({...t,cursor:"81",hasMore:true,keys:largeKeys})));
    const pages = await read("scan_dbs",{targets:[targets[0],{...targets[1],cursor:"37"}]});
    assert.deepEqual(pages.map(row => [row.db,row.cursor,row.hasMore,row.keys[0]]),[[1,"37",true,renewed],[2,"0",false,renewed]]);
    await assert.rejects(remove("scan_dbs",{targets}), /Unknown tool/);
    const selection = {targets, prefixes:["cache:重","cache:la"],
        folders:[{path:["cache","private"],selected:true}], keys:[{key:privateKey,selected:false}]};
    await assert.rejects(read("delete_start",selection), /Unknown tool/);
    await assert.rejects(remove("delete_start",{...selection,targets:[targets[0],targets[0]]}));
    await assert.rejects(remove("delete_start",{targets}));
    for (const keys of byDb.values()) keys.length = 0;
    const started = await remove("delete_start",selection);
    const tasks = started.map(({connectionId,db,taskId}) => ({connectionId,db,taskId}));
    assert.notEqual(tasks[0].taskId,tasks[1].taskId);
    assert.ok((await other("delete_step",{tasks})).every(row => row.error));
    assert.ok((await remove("delete_stop",{tasks:[{...tasks[0],db:2}]}))[0].error);
    assert.ok((await remove("delete_progress",{tasks})).every(row => row.deleted===0));
    assert.deepEqual([...byDb.values()],[[],[]]);
    const batch = await remove("delete_step",{tasks});
    assert.ok(batch.every(row => row.deleted===2 && !row.done));
    assert.equal(pending(),4);
    assert.deepEqual(await remove("delete_progress",{tasks}),batch);
    const [stop] = await remove("delete_stop",{tasks:[tasks[0]]});
    assert.ok(stop.done && stop.stopped);
    const [finish] = await remove("delete_step",{tasks:[tasks[1]]});
    assert.ok(finish.done && finish.deleted===3 && finish.skipped===1);
    assert.deepEqual(byDb.get(1).sort(),[renewed,nested].sort());
    assert.deepEqual(byDb.get(2).sort(),[renewed,nested,last].sort());
    assert.equal(pending(),0);
});
