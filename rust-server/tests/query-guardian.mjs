import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";

const id = () => randomUUID().replaceAll("-", "");

async function until(description, check) {
    const deadline = performance.now() + 5000;
    do {
        const result = await check();
        if (result) return result;
        await delay(100);
    } while (performance.now() < deadline);
    assert.fail("Timed out waiting for " + description);
}

// Disposable server and isolated MySQL only. crash must kill just the parent.
// observe opens a new mysql -N -B connection per call, including concurrent calls.
export async function checkGuardian({api, url, server, observe, children, crash}) {
    const database = "search_space";
    const jobs = [];
    const control = (job, action) => api(url + "/query/control", {...job, action});

    async function start(sql) {
        const job = {session: id(), runId: id()};
        jobs.push(job);
        const {results: [result]} = await api(url + "/query", {
            session: job.session, database, sql: "SELECT CONNECTION_ID()",
        });
        const cid = result.rows[0][0];
        assert.match(cid, /^\d+$/);
        const {state} = await api(url + "/query", {...job, managed: true, database, sql});
        assert.equal(state, "running");
        return {job, cid};
    }

    try {
        // Stay inside the 30s watch grace period so disconnect cleanup cannot mask a failure.
        const slow = "SELECT CONNECTION_ID(), SLEEP(90)";
        const active = await Promise.all([start(slow), start(slow)]);
        const ids = active.map(tab => tab.cid).join(",");
        const threads = `FROM information_schema.PROCESSLIST WHERE ID IN (${ids})`;
        const sleeping = async () =>
            (await observe(`SELECT COUNT(*) ${threads} AND STATE = 'User sleep'`)).trim() === "2";
        await until("both managed MySQL sleeps", sleeping);
        const guardians = await children(server.pid);
        assert.equal(guardians.length, 1, "Expected one shared guardian");

        const completed = await start("SELECT CONNECTION_ID()");
        await until("short query completion", async () => {
            const status = await control(completed.job, "status");
            if (status.state === "running") return false;
            assert.equal(status.state, "done", status.error);
            assert.deepEqual(status.result.results[0].rows, [[completed.cid]]);
            return true;
        });
        await control(completed.job, "ack");
        assert.deepEqual(await children(server.pid), guardians);

        // Identify the independent query in PROCESSLIST before killing the parent.
        // Its final result also rules out a delayed interruption by the guardian.
        const marker = id();
        async function verifyCrash() {
            const independent = await until("independent MySQL sleep", async () =>
                (await observe(`SELECT ID FROM information_schema.PROCESSLIST
                    WHERE STATE = 'User sleep' AND INFO LIKE '%${marker}%'`)).trim());
            assert.match(independent, /^\d+$/);
            assert.ok(await sleeping(), "Managed query ended before crash");
            const started = performance.now();
            await crash();
            await until("managed MySQL connections to disappear", async () =>
                (await observe(`SELECT COUNT(*) ${threads}`)).trim() === "0");
            const elapsed = performance.now() - started;
            assert.ok(elapsed < 5000, `Crash cleanup took ${elapsed} ms`);
            await until("guardian exit", async () => (await children(server.pid)).length === 0);
            return {elapsed, independent};
        }
        const [output, {elapsed, independent}] = await Promise.all([
            observe(`SELECT CONNECTION_ID(), SLEEP(12), '${marker}'`),
            verifyCrash(),
        ]);
        assert.deepEqual(output.trim().split("\t"), [independent, "0", marker]);
        return {cleanupMs: elapsed, guardianPid: guardians[0]};
    } finally {
        if (server.exitCode === null && server.signalCode === null) {
            await Promise.allSettled(jobs.map(job => control(job, "close")));
        }
    }
}
