import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";

const id = () => randomUUID().replaceAll("-", "");

async function until(description, timeout, check) {
    const deadline = performance.now() + timeout;
    do {
        const result = await check();
        if (result) return result;
        await delay(250);
    } while (performance.now() < deadline);
    assert.fail("Timed out waiting for " + description);
}

// Use an isolated MySQL fixture with search_space selected and auto-commit enabled.
// api supplies the database authorization and unwraps the HTTP response envelope.
export async function checkLifecycle({api, url, origin, long = false}) {
    const database = "search_space";
    const observer = id();
    const tabs = [];
    const watch = new URL("/databaseManager/query-watch", origin);
    watch.protocol = watch.protocol === "https:" ? "wss:" : "ws:";

    async function rows(session, sql) {
        const {results: [result]} = await api(url + "/query", {session, database, sql});
        assert.ok(!result.error, result.error);
        return result.rows ?? [];
    }
    const connectionId = async session => (await rows(session, "SELECT CONNECTION_ID()"))[0][0];
    const control = ({session, runId}, action, attach = false) =>
        api(url + "/query/control", {session, runId, action, attach});

    async function attach(tab) {
        const {state, ticket} = await control(tab, "status", true);
        assert.equal(state, "running");
        assert.ok(ticket);
        const socket = tab.socket = new WebSocket(watch);
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Watch handshake timeout")), 5000);
            socket.onopen = () => socket.send(ticket);
            socket.onmessage = ({data}) => {
                clearTimeout(timer);
                if (data === "ready") resolve();
                else reject(new Error("Unexpected watch handshake"));
            };
            socket.onclose = socket.onerror = () => {
                clearTimeout(timer);
                reject(new Error("Watch closed before ready"));
            };
        });
    }

    async function start(seconds) {
        const tab = {session: id(), runId: id()};
        tabs.push(tab);
        tab.cid = await connectionId(tab.session);
        assert.match(tab.cid, /^\d+$/);
        // MySQL may return 1 instead of an interruption error for SLEEP alone.
        const sql = `SELECT CONNECTION_ID(); SELECT CONNECTION_ID(), SLEEP(${seconds}); SELECT 42`;
        const {state} = await api(url + "/query", {
            session: tab.session, runId: tab.runId, managed: true, database, sql,
        });
        assert.equal(state, "running");
        await attach(tab);
        return tab;
    }

    async function done(tab, timeout) {
        return until("query completion", timeout, async () => {
            const status = await control(tab, "status");
            if (["running", "stopping"].includes(status.state)) return;
            assert.equal(status.state, "done", status.error);
            return status;
        });
    }

    // Verify the actual server thread independently of the managed job registry.
    const process = tab => rows(observer,
        `SELECT STATE FROM information_schema.PROCESSLIST WHERE ID = ${tab.cid}`);
    const sleeping = async tab => (await process(tab))[0]?.[0] === "User sleep";

    try {
        const seconds = long ? 125 : 40;
        const survivor = await start(seconds);
        const manual = await start(60);
        const abandoned = await start(60);
        assert.equal(new Set(tabs.map(tab => tab.cid)).size, tabs.length);
        for (const tab of tabs) {
            await until("MySQL SLEEP", 5000, () => sleeping(tab));
            assert.equal((await control(tab, "status")).progress.statement, 2);
        }

        abandoned.socket.close();
        const disconnected = performance.now();
        survivor.socket.close();
        await delay(500);
        await attach(survivor);
        await control(manual, "stop");
        const stopped = await done(manual, 5000);
        assert.equal(stopped.stopped, true);
        assert.deepEqual(stopped.result.results[0].rows, [[manual.cid]]);
        assert.ok(stopped.result.results.every(result => result.statement < 3));
        assert.ok(await sleeping(survivor));
        assert.ok(await sleeping(abandoned));
        assert.deepEqual((await control(manual, "status")).result, stopped.result);
        await control(manual, "ack");
        assert.equal((await control(manual, "status")).state, "missing");
        assert.equal(await connectionId(manual.session), manual.cid);

        await delay(Math.max(0, 28000 - (performance.now() - disconnected)));
        assert.ok(await sleeping(abandoned), "Query stopped before disconnect grace period");
        await until("disconnected MySQL thread cleanup", 10000, async () =>
            (await process(abandoned)).length === 0);
        assert.equal((await control(abandoned, "status")).state, "missing");

        const completed = await done(survivor, (seconds + 10) * 1000 - (performance.now() - disconnected));
        assert.ok(!completed.stopped);
        await control(survivor, "stop");
        assert.equal((await control(survivor, "status")).stopped, false);
        assert.deepEqual(completed.result.results.map(result => result.rows),
            [[[survivor.cid]], [[survivor.cid, "0"]], [["42"]]]);
        assert.ok(completed.result.elapsedMs >= seconds * 1000 - 100);
        await control(survivor, "ack");
    } finally {
        for (const tab of tabs) tab.socket?.close();
        await Promise.allSettled(tabs.map(tab => control(tab, "close")));
        await Promise.allSettled([observer, ...tabs.map(tab => tab.session)].map(session =>
            api(url + "/session", {session, action: "close"})));
    }
}
