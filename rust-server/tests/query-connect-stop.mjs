import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {startStandalone} from "./standalone.mjs";

const token = () => randomUUID().replaceAll("-", "");

test("stopping a managed query interrupts an unfinished MySQL handshake and frees the session", {timeout: 35000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), "toolbox-query-connect-"));
    const sockets = [];
    // Complete TCP connect, but never send a MySQL greeting. No credentials,
    // SQL or live databases are needed to exercise cancellation during login.
    const listener = createServer(socket => {
        sockets.push(socket);
        socket.on("error", error => {
            if (error.code !== "ECONNRESET") assert.fail(error);
        });
        socket.resume();
    });
    let service;
    t.after(async () => {
        if (service && service.exitCode === null && !service.signalCode) {
            const exited = once(service, "exit");
            service.kill();
            await exited;
        }
        for (const socket of sockets) socket.destroy();
        if (listener.listening) {
            const closed = once(listener, "close");
            listener.close();
            await closed;
        }
        await rm(dir, {recursive: true, force: true, maxRetries: 5});
    });
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const standalone = await startStandalone(dir);
    service = standalone.service;
    async function post(path, body, signal = AbortSignal.timeout(5000), expected = 200, headers = {}) {
        const response = await standalone.request(standalone.base + path, {
            method: "POST", signal, body: JSON.stringify(body),
            headers: {"content-type": "application/json", "x-node-tools-database": "1", ...headers},
        });
        const packet = await response.json();
        assert.equal(packet.code, expected, path + " " + packet.message);
        if (expected !== 200) return packet.message;
        return packet.result;
    }

    const connections = "/databaseManager/connections";
    const {id} = await post(connections, {
        name: "stalled-login", host: "127.0.0.1", port: listener.address().port,
        user: "fixture", password: "", settings: {readOnly: true},
    });
    const query = connections + "/" + id + "/query";
    const session = token();
    await t.test("stop before registration blocks late submission even after ACK", async () => {
        const runId = token();
        const signal = AbortSignal.timeout(3000);
        const control = action => post(query + "/control", {session, runId, action}, signal);
        for (const action of ["stop", "status", "stop"]) {
            const result = await control(action);
            assert.equal(result.state, "done");
            assert.equal(result.stopped, true);
        }
        await control("ack");
        await post(query, {session, runId, managed: true, sql: "SELECT 1"}, signal);
        // Allow the async worker to reach the listener if the cancellation was lost.
        await delay(250);
        assert.equal(sockets.length, 0, "A cancelled run must not open a MySQL socket");
    });

    // The second run must reach a fresh handshake on the same session after ACK.
    for (let i = 0; i < 2; i++) {
        const runId = token();
        const control = (action, signal) => post(query + "/control", {session, runId, action}, signal);
        const accepted = once(listener, "connection", {signal: AbortSignal.timeout(5000)});
        const [start, [socket]] = await Promise.all([
            post(query, {session, runId, managed: true, sql: "SELECT 1"}), accepted,
        ]);
        assert.equal(start.state, "running");
        const status = await control("status");
        assert.equal(status.state, "running");
        assert.equal(status.phase, "connecting");
        assert.equal(socket.destroyed, false);

        // Require actual socket disposal as well as the terminal registry state.
        const signal = AbortSignal.timeout(3000);
        await control("stop", signal);
        let final;
        do {
            final = await control("status", signal);
            if (final.state !== "running" && final.state !== "stopping") break;
            await delay(25, undefined, {signal});
        } while (true);
        assert.ok(["done", "error"].includes(final.state), final.state);
        assert.equal(final.stopped, true);
        while (!socket.closed) await delay(10, undefined, {signal});
        assert.equal(sockets.length, i + 1, "Stopping before login must not open a KILL connection");
        await control("ack");
        assert.equal((await control("status")).state, "missing");
    }

    await t.test("cancel export interrupts connection setup before MySQL login", async () => {
        const url = connections + "/" + id + "/export";
        const accepted = once(listener,"connection",{signal:AbortSignal.timeout(5000)});
        const {jobId} = await post(url,{session,source:"table",database:"fixture",table:"items",format:"json"});
        const [socket] = await accepted;
        const job = url + "/" + jobId;
        const signal = AbortSignal.timeout(3000);
        const status = await post(job + "/progress",{attach:true},signal);
        assert.ok(status.ticket);
        await post(job + "/cancel",{},signal);
        await post(job + "/cancel",{},signal); // replay a lost confirmation
        assert.match(await post(url + "/" + token() + "/cancel",{},signal,410), /无法确认停止/);
        while (!socket.closed) await delay(10,undefined,{signal});
        assert.equal(sockets.length,3);
    });

    await t.test("remote cancellation before registration blocks late export without claiming a receipt", async () => {
        const url = connections + "/" + id + "/export";
        const key = token();
        const headers = {"x-node-tools-app-query":"1","x-node-tools-export-id":key};
        const input = {session,source:"table",database:"fixture",table:"items",format:"json"};
        for (let i = 0; i < 2; i++) {
            await post(url + "/" + key + "/cancel", {}, undefined, 410);
            assert.match(await post(url, input, undefined, 400, headers), /导出已取消/);
        }
        assert.equal(sockets.length, 3);
    });

    await t.test("guardian close before retained SQL registration prevents late execution", async () => {
        const runId = token();
        const control = action => post(query + "/control", {session, runId, action});
        const headers = {"x-node-tools-app-query":"1"};
        const input = {session, runId, managed:true, retainOnDisconnect:true, sql:"SELECT 1"};
        // Guardian cleanup uses account auth without the submit-only App marker.
        await control("close");
        await control("close");
        await control("ack");
        for (let i = 0; i < 2; i++) {
            const result = await post(query, input, undefined, 200, headers);
            assert.equal(result.state, "done");
            assert.equal(result.stopped, true);
        }
        await delay(150);
        assert.equal(sockets.length, 3, "A late retained query must not open a MySQL socket");
    });
});
