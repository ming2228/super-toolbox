import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {parseCommand} from "./redis-resp.mjs";
import {startStandalone} from "./standalone.mjs";

test("Redis single and batch writes release the workspace and never replay a lost reply", {timeout:60000}, async t => {
    const dir = await mkdtemp(join(tmpdir(),"toolbox-redis-worker-"));
    const host = "127.0.0.1";
    const commands = [];
    const redis = createServer(socket => {
        let pending = Buffer.alloc(0);
        socket.on("error", () => socket.destroy());
        socket.on("data", chunk => {
            pending = Buffer.concat([pending, chunk]);
            while (pending.length) {
                const parsed = parseCommand(pending);
                if (!parsed) break;
                pending = pending.subarray(parsed.offset);
                const [command,key] = parsed.parts;
                if (command.toUpperCase() !== "DEL") {
                    socket.write("+OK\r\n");
                    continue;
                }
                commands.push(key);
                if (key === "lost") socket.destroy();
                else if (key === "timeout") redis.emit("timeoutWrite");
                else if (!redis.emit("del", socket)) socket.write(":1\r\n");
            }
        });
    });
    let service;
    t.after(async () => {
        if (service && service.exitCode === null && !service.signalCode) {
            const done = once(service,"exit");
            service.kill();
            await done;
        }
        redis.close();
        await rm(dir,{recursive:true,force:true});
    });
    redis.listen(0,host);
    await once(redis,"listening");
    const standalone = await startStandalone(dir);
    service = standalone.service;
    async function api(path, body) {
        const response = await standalone.request(standalone.base+path,{
            method:body ? "POST" : "GET", headers:{"content-type":"application/json"},
            body:JSON.stringify(body), signal:t.signal
        });
        return response.json();
    }
    const root = "/redis/connections";
    const {id} = (await api(root,{name:"slow",host,port:redis.address().port})).result;
    const second = (await api(root,{name:"target",host,port:redis.address().port})).result.id;
    const single = root+"/"+id+"/keys/delete";
    const delay = Number(process.env.SUPER_TOOLBOX_TEST_REDIS_DELAY_MS ?? 1200);
    assert.ok(Number.isFinite(delay) && delay > 0 && delay < 5000, "delay must stay below the Redis command timeout");
    const blocked = [];
    for (const [path,body] of [
        [single,{key:"single"}],
        ["/redis/batch",{targets:[{connectionId:id,db:0},{connectionId:second,db:0}],deletes:["batch"],writes:[]}]
    ]) {
        const entered = once(redis,"del",{signal:t.signal});
        const write = api(path,body);
        const [socket] = await Promise.race([entered,write.then(packet => {
            throw new Error("Redis call returned before DEL: "+packet.message);
        })]);
        // Release only after the SQLite read returns. A watchdog also lets a
        // pre-fix binary finish, so the same test reports comparison timings.
        const release = () => socket.write(":1\r\n");
        const timer = setTimeout(() => { blocked.push(path); release(); }, delay);
        const start = performance.now();
        const read = await api(root);
        t.diagnostic(path+" parallel read "+(performance.now()-start).toFixed(1)+" ms");
        if (path === "/redis/batch") {
            // A second destination must stay pinned to the original request.
            const deleted = await api(root+"/"+second+"/delete",{});
            assert.equal(deleted.code,200,deleted.message);
        }
        clearTimeout(timer);
        if (!blocked.includes(path)) release();
        assert.ok(read.result.some(item => item.id === id));
        const packet = await write;
        assert.equal(packet.code,200,packet.message);
        if (path === "/redis/batch") assert.deepEqual(packet.result.results.map(r=>r.deleted),[["batch"],["batch"]]);
    }
    // Withhold the reply until the real five-second command timeout. A local
    // lookup must finish first, and an ambiguous mutation must not be replayed.
    const entered = once(redis, "timeoutWrite", {signal:t.signal});
    let finished = false;
    const pending = api(single, {key:"timeout"}).finally(() => { finished = true; });
    await entered;
    const start = performance.now();
    assert.equal((await api("/httpClient/collections")).code, 200);
    const localMs = performance.now()-start;
    const overtook = !finished;
    const timeout = await pending;
    t.diagnostic("timeout read "+localMs.toFixed(1)+" ms, write "+(performance.now()-start).toFixed(1)+" ms");
    assert.notEqual(timeout.code, 200);
    assert.match(timeout.message,/超时/);
    assert.notEqual((await api(single,{key:"lost"})).code,200);
    assert.deepEqual(commands,["single","batch","batch","timeout","lost"]);
    assert.ok(overtook,"local read waited for timeout");
    assert.deepEqual(blocked,[],"storage read waited for Redis");
});
