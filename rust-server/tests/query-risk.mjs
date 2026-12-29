// Run from the repository root after building the debug server. MySQL 8's
// mysqld and mysql must be on PATH. All data lives in a fresh temporary directory.
import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {startStandalone} from "./standalone.mjs";

const host = "127.0.0.1";
const database = "fixture";
const id = () => randomUUID().replaceAll("-", "");

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), "toolbox-risk-"));
    const children = [];
    t.after(async () => {
        for (const child of children.reverse()) {
            if (child.pid && child.exitCode === null && !child.signalCode) {
                const done = once(child, "exit");
                child.kill();
                await done;
            }
        }
        await rm(dir, {recursive: true, force: true, maxRetries: 5});
    });
    const password = randomUUID();
    const data = "--datadir=" + join(dir, "db");
    execFileSync("mysqld", ["--no-defaults", "--initialize-insecure", data, "--log-error=init.log"],
        {cwd: dir, windowsHide: true});
    const init = join(dir, "seed.sql");
    await writeFile(init, [
        "ALTER USER 'root'@'localhost' IDENTIFIED BY '" + password + "';",
        "CREATE DATABASE fixture;",
        "CREATE TABLE fixture.items (id INT PRIMARY KEY, hits INT DEFAULT 0);",
        "INSERT INTO fixture.items (id) WITH RECURSIVE seq AS (SELECT 1 n UNION ALL SELECT n+1 FROM seq WHERE n<1000) SELECT n FROM seq;",
        "INSERT INTO fixture.items (id) VALUES (1001);",
        "CREATE TABLE fixture.scratch (id INT PRIMARY KEY);",
    ].join("\n"), {mode: 0o600});
    const socket = createServer().listen(0, host);
    await once(socket, "listening");
    const {port} = socket.address();
    socket.close();
    await once(socket, "close");
    const pid = join(dir, "mysql.pid");
    const monitor = process.platform === "win32" ? ["--no-monitor"] : [];
    const mysql = spawn("mysqld", ["--no-defaults", ...monitor, data, "--bind-address=" + host, "--mysqlx=OFF",
        "--port=" + port, "--pid-file=" + pid, "--socket=" + join(dir, "mysql.sock"),
        "--init-file=" + init, "--console"], {cwd: dir, windowsHide: true, stdio: "inherit"});
    children.push(mysql);
    // Verify the new daemon's PID and random password before connecting the app.
    const read = sql => execFileSync("mysql", ["--no-defaults", "--no-login-paths", "--protocol=TCP",
        "--host=" + host, "--port=" + port, "-uroot", "-BN", database, "-e", sql], {
        cwd: dir, encoding: "utf8", windowsHide: true, env: {...process.env, MYSQL_PWD: password},
    }).trim().replaceAll("\r\n", "\n");
    for (let i = 0; i < 200; i++) {
        assert.equal(mysql.exitCode, null);
        if ((await readFile(pid, "utf8").catch(() => "")).trim() === String(mysql.pid)) break;
        await delay(100);
    }
    assert.equal((await readFile(pid, "utf8")).trim(), String(mysql.pid));
    const stats = () => read("SELECT COUNT(*), SUM(hits) FROM items");
    assert.equal(stats(), "1001\t0");

    const {service, base, request} = await startStandalone(dir);
    children.push(service);
    const connections = base + "/databaseManager/connections";
    async function post(url, body, expected = 200) {
        const response = await request(url, {
            method: "POST", headers: {"content-type": "application/json", "x-node-tools-database": "1"},
            body: JSON.stringify(body),
        });
        const packet = await response.json();
        assert.equal(packet.code, expected, url + " " + packet.message);
        return packet.result;
    }
    const create = async settings => {
        const {id} = await post(connections, {name: settings ? "restricted" : "risk", host, port,
            user: "root", password, settings});
        return connections + "/" + id;
    };
    return {create, post, stats, read, request, base};
}

test("MySQL serial script batches retry safely and only a direct local browser can request local export", {timeout:90000}, async t => {
    const {create, request, post, base} = await fixture(t);
    const route = await create() + "/export";
    const input = {source:"table",database,table:"items",session:id(),format:"csv",threads:1};
    const local = async (url,body,headers={},expected=200) => {
        const response = await request(url,{method:"POST",body:JSON.stringify(body),headers:{
            "content-type":"application/json", "x-node-tools-database":"1", origin:base, ...headers}});
        const result = await response.json();
        assert.equal(result.code,expected,result.message);
        return result.result;
    };
    async function wait(job) {
        for(let i=0;i<200;i++) {
            const progress = await post(job+"/progress",{});
            if (progress.status === "running") { await delay(25); continue; }
            assert.equal(progress.status,"done",progress.message);
            return progress.rows;
        }
        assert.fail("export timeout");
    }
    const start = await local(route,{...input,processing:{
        sourceColumns:["id","hits"],columns:["identifier"],limitBy:"filtered"}});
    assert.equal(start.submitNext,true);
    assert.equal(start.localSave,true);
    const job = route+"/"+start.jobId;
    let n=0, submit;
    for(;;) {
        const body = {id:n,submit};
        const batch = await post(job+"/next",body);
        submit = undefined;
        if(batch.waiting) continue;
        if(batch.done) break;
        assert.equal(batch.id,n++);
        assert.deepEqual(await post(job+"/next",body),batch);
        submit = {id:batch.id,rows:batch.rows.map(([id])=>[id]),filterErrors:0,transformErrors:0};
    }
    assert.ok(n>1);
    assert.equal(await wait(job),1001);
    const response = await request(job+"/download",{method:"POST",body:"{}",headers:{
        "content-type":"application/json","x-node-tools-database":"1"}});
    const csv = new TextDecoder("utf-8",{ignoreBOM:true}).decode(await response.arrayBuffer());
    assert.equal(csv,"\ufeffidentifier\r\n"+Array.from({length:1001},(_,i)=>String(i+1)+"\r\n").join(""));
    const proxy = {"x-forwarded-host":"localhost"};
    const remote = await local(route,input,proxy);
    assert.equal(remote.localSave,false);
    const second=route+"/"+remote.jobId;
    assert.equal(await wait(second),1001);
    // Deliberately invalid name keeps the fixture safe even if access checks regress.
    await local(second+"/download",{localFile:"invalid:name"},proxy,400);
});

test("MySQL console checks the entire batch before any write", {timeout: 90000}, async t => {
    const {create, post, stats, read} = await fixture(t);
    const query = await create() + "/query";
    const session = id();
    const input = sql => ({session, database, sql});
    const check = sql => post(query + "/preflight", input(sql));
    const execute = (sql, approval = {}) => post(query, {...input(sql), ...approval});
    const reject = (sql, approval = {}) => post(query, {...input(sql), ...approval}, 400);
    const approve = async sql => {
        const {risks, ticket} = await check(sql);
        assert.ok(ticket);
        return {riskTicket: ticket, confirmations: risks.filter(r => r.level === "high").map(r => r.confirmation)};
    };
    async function managed(sql, approval = {}) {
        const runId = id();
        const control = action => post(query + "/control", {session, runId, action});
        const start = await execute(sql, {managed: true, runId, ...approval});
        assert.equal(start.state, "running");
        for (let i = 0; i < 200; i++) {
            const status = await control("status");
            if (status.state !== "running") {
                await control("ack");
                return status;
            }
            await delay(25);
        }
        assert.fail("Timed out waiting for managed query");
    }

    const select = "SELECT 'DELETE; DROP' AS literal, COUNT(*) FROM items";
    assert.deepEqual((await check(select)).risks, []);
    assert.deepEqual((await execute(select)).results[0].rows, [["DELETE; DROP", "1001"]]);
    for (const [count, level] of [[0, "low"], [10, "low"], [11, "medium"], [1000, "medium"], [1001, "high"]]) {
        const sql = "UPDATE items SET hits=hits+1 WHERE id <= " + count;
        const {risks} = await check(sql);
        assert.equal(risks.length, 1);
        const [risk] = risks;
        assert.deepEqual([risk.statement, risk.action, risk.count, risk.level], [1, "UPDATE", count, level], risk.reason);
        if (level !== "low") {
            assert.deepEqual(risk.preview.columns, ["id", "hits"]);
            assert.equal(risk.preview.rows.length, 5);
            for (const [key, hits] of risk.preview.rows) {
                assert.ok(+key >= 1 && +key <= count);
                assert.equal(hits, "0");
            }
        }
        await reject(sql);
    }
    for (const sql of ["DELETE FROM items", "UPDATE items SET hits=1 WHERE ABS(id)=1",
        "TRUNCATE TABLE items", "ALTER TABLE items DROP COLUMN hits"]) {
        const {risks: [risk]} = await check(sql);
        assert.equal(risk.level, "high", sql);
        assert.ok(risk.confirmation);
    }
    const update = "UPDATE items SET hits=hits+1 WHERE id=1";
    assert.ok((await execute("SHOW TABLES")).results[0].rows.some(([table]) => table === "items"));
    const single = (await check(update)).risks[0];
    assert.deepEqual([single.count, single.level], [1, "low"]);
    const limited = (await check("DELETE FROM items WHERE id>2 ORDER BY id DESC LIMIT 11")).risks[0];
    assert.deepEqual([limited.count, limited.level], [11, "medium"]);
    assert.deepEqual(limited.preview.rows.map(([key]) => key), ["1001", "1000", "999", "998", "997"]);
    const restricted = await create({readOnly: true, databases: [database]}) + "/query";
    await post(restricted + "/preflight", input(update), 403);
    await post(restricted, input(update), 403);
    await reject(update + " OR id=2", await approve(update));
    const stale = await approve(update);
    await check(update);
    await reject(update, stale);
    await reject(update, {...await approve(update), session: id()});
    await reject(update, {...await approve(update), database: "mysql"});
    assert.equal(stats(), "1001\t0");
    const approval = await approve(update);
    await execute(update, approval);
    await reject(update, approval);
    assert.equal(stats(), "1001\t1");

    const batch = "INSERT INTO items VALUES (1002,7); SELECT 'a;b'; " +
        "UPDATE items SET hits=hits+1 WHERE id <= 1001; DELETE FROM items WHERE id=2; DROP TABLE scratch";
    const exists = () => read("SHOW TABLES LIKE 'scratch'");
    const {risks, statementCount} = await check(batch);
    assert.equal(statementCount, 5);
    assert.deepEqual(risks.map(r => [r.statement, r.action]), [[3, "UPDATE"], [4, "DELETE"], [5, "DROP"]]);
    assert.equal(risks[0].level, "high");
    assert.equal(risks[2].level, "high");
    assert.equal(risks[2].confirmation, "scratch");
    await reject(batch);
    const denied = await managed(batch);
    assert.equal(denied.state, "error");
    assert.match(denied.error, /确认/);
    await reject(batch, {...await approve(batch), confirmations: []});
    const wrong = await approve(batch);
    wrong.confirmations[wrong.confirmations.length - 1] = "other";
    await reject(batch, wrong);
    assert.equal(stats(), "1001\t1");
    assert.equal(exists(), "scratch");

    const done = await managed(batch, await approve(batch));
    assert.equal(done.state, "done", done.error);
    const {results} = done.result;
    assert.equal(results.length, 5);
    for (const result of results) assert.ok(!result.error, result.error);
    assert.deepEqual(results[1].rows, [["a;b"]]);
    assert.equal(stats(), "1001\t1008");
    assert.equal(read("SELECT id,hits FROM items WHERE id IN (1,2,1002) ORDER BY id"), "1\t2\n1002\t7");
    assert.equal(exists(), "");
});

test("MySQL table search pages and JSON exports apply the same grouped filters", {timeout: 90000}, async t => {
    const {create, post, read, request} = await fixture(t);
    read("CREATE TABLE labels (id INT PRIMARY KEY, label VARCHAR(40)); " +
        "INSERT INTO labels VALUES (1,NULL),(2,'O''Brien,?'),(3,'blue'),(4,'blue'),(5,'other')");
    const connection = await create({readOnly: true, databases: [database]});
    const target = {database, table: "labels", session: id()};
    const search = connection + "/rows/search?" + new URLSearchParams(target);
    const exportUrl = connection + "/export";
    async function verify(where, expected, parameterCount) {
        const preview = [];
        for (let offset = 0; offset === 0 || offset < expected.length; offset += 2) {
            const page = await post(search + "&size=2&page=" + (1 + offset / 2), {where});
            assert.equal(page.hasNext, offset + 2 < expected.length);
            assert.deepEqual(page.rows.map(row => row.cells), expected.slice(offset, offset + 2));
            for (const {cells: [id, label]} of page.rows) preview.push({id, label});
        }
        const {jobId} = await post(exportUrl, {...target, source: "table", format: "json", where});
        const job = exportUrl + "/" + jobId;
        for (let i = 0; i < 400; i++) {
            const progress = await post(job + "/progress", {});
            if (progress.status === "running") {
                await delay(25);
                continue;
            }
            assert.equal(progress.status, "done", progress.message);
            assert.equal(progress.rows, expected.length);
            assert.equal(progress.totalRows, expected.length);
            assert.equal(progress.sql.split("?").length - 1, parameterCount);
            assert.doesNotMatch(progress.sql, /Brien|blue/);
            const response = await request(job + "/download", {
                method: "POST", body: "{}", headers: {"content-type": "application/json", "x-node-tools-database": "1"},
            });
            assert.deepEqual(await response.json(), preview);
            return;
        }
        assert.fail("Filtered export timeout");
    }

    const first = {column: "id", op: "eq", values: ["1"]};
    const blue = {column: "label", op: "eq", values: ["blue"]};
    const labels = {column: "label", op: "in", values: ["O'Brien,?", "blue"]};
    const exclude = {column: "id", op: "notIn", values: ["1", "3"]};
    await verify({mode: "any", conditions: [first, blue]}, [["1", null], ["3", "blue"], ["4", "blue"]], 2);
    await verify({mode: "all", conditions: [first, blue]}, [], 2);

    // A OR B AND C includes row 1, whereas (A OR B) AND C excludes it.
    const matches = [["2", "O'Brien,?"], ["4", "blue"]];
    const either = [{...first, join: "or"}, {...labels, join: "or"}];
    await verify({mode: "any", conditions: [...either, {...exclude, join: "and"}]}, [["1", null], ...matches], 5);
    await verify({mode: "all", conditions: [{mode: "all", conditions: either}, exclude]}, matches, 5);
    await verify({mode: "all", conditions: [first, {join: "or", mode: "all", conditions: [labels, exclude]}]},
        [["1", null], ...matches], 5);
});
