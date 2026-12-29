// Node 24: node loop-layout.mjs > new-loop-layout.jsonl
// Storage only. Precompute synthetic Base64 text with 12-byte IV and 16-byte tag overhead.
// One writer, one run, no competing reader. Timings in ms, sizes in bytes.
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";

const source = readFileSync(new URL("../../src/storage/loop_data.sql", import.meta.url), "utf8");
const resultTable = /CREATE TABLE IF NOT EXISTS loop_data\.loop_result \([\s\S]*?\)\s*(?:WITHOUT ROWID)?;/;
const create = source.match(resultTable)?.[0];
assert.ok(create?.includes("detail_enc TEXT NOT NULL"));
const rowid = create.replace(/\s*WITHOUT ROWID;/, ";");
const original = rowid.replace(/;$/, " WITHOUT ROWID;");
const split = original.replace("detail_enc TEXT NOT NULL,", "") + `
    CREATE TABLE loop_data.loop_detail(
        run_id TEXT NOT NULL, iteration INTEGER NOT NULL, detail_enc TEXT NOT NULL,
        PRIMARY KEY(run_id, iteration),
        FOREIGN KEY(run_id, iteration) REFERENCES loop_result(run_id, iteration) ON DELETE CASCADE
    );`;
const layouts = {original, rowid, split, cache: original, checkpoint: original};
const id = "00000000-0000-4000-8000-000000000001";
const pageSize = 50;
function fixture(bytes, iteration) {
    const data = Buffer.alloc(bytes + 28, iteration % 251);
    data.writeUInt32BE(iteration);
    return data.toString("base64");
}
function stats(ms) {
    const sorted = ms.toSorted((a, b) => a - b);
    const percentile = p => +sorted[Math.ceil(ms.length * p) - 1].toFixed(4);
    return {n: ms.length, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: percentile(1)};
}
function measure(layout, rows) {
    const dir = mkdtempSync(join(tmpdir(), "loop-layout-"));
    const file = join(dir, "loop.db");
    let db;
    try {
        db = new DatabaseSync(":memory:");
        db.prepare("ATTACH DATABASE ? AS loop_data").run(file);
        db.exec("PRAGMA foreign_keys=ON; PRAGMA loop_data.synchronous=FULL;");
        db.exec(source.replace(resultTable, layouts[layout]));
        if (layout === "cache") db.exec("PRAGMA loop_data.cache_size=-16384");
        if (layout === "checkpoint") db.exec("PRAGMA wal_autocheckpoint=4096");
        const pragma = name => Object.values(db.prepare("PRAGMA loop_data." + name).get())[0];
        assert.equal(pragma("journal_mode"), "wal");
        assert.equal(pragma("synchronous"), 2);
        assert.equal(pragma("foreign_keys"), 1);
        const settings = {sqlite: process.versions.sqlite, node: process.version,
            cache: pragma("cache_size"), checkpoint: pragma("wal_autocheckpoint"), page: pragma("page_size")};
        db.prepare("INSERT INTO loop_data.loop_run(id,request_id,snapshot_enc) VALUES(?,'req',?)").run(id, fixture(480, 0));
        const separate = layout === "split";
        const insert = db.prepare("INSERT INTO loop_data.loop_result VALUES" + (separate ? "(?,?,?)" : "(?,?,?,?)"));
        const detail = separate && db.prepare("INSERT INTO loop_data.loop_detail VALUES(?,?,?)");
        const update = db.prepare("UPDATE loop_data.loop_run SET snapshot_enc=? WHERE id=? AND finished_order IS NULL");
        const write = [];
        const start = performance.now();
        for (const row of rows) {
            const t = performance.now();
            db.exec("SAVEPOINT loop_write");
            if (separate) {
                insert.run(id, row.i, row.summary);
                detail.run(id, row.i, row.detail);
            } else insert.run(id, row.i, row.summary, row.detail);
            assert.equal(update.run(row.snapshot, id).changes, 1);
            db.exec("RELEASE loop_write");
            write.push(performance.now() - t);
        }
        const writeMs = performance.now() - start;
        const walBytes = statSync(file + "-wal").size;
        const flush = performance.now();
        assert.equal(db.prepare("PRAGMA loop_data.wal_checkpoint(TRUNCATE)").get().busy, 0);
        const flushMs = performance.now() - flush;
        const bytes = statSync(file).size;
        db.close();
        db = new DatabaseSync(file);
        if (layout === "cache") db.exec("PRAGMA cache_size=-16384");
        const list = db.prepare("SELECT summary_enc FROM loop_result WHERE run_id=? AND iteration>? ORDER BY iteration LIMIT ?");
        const read = [];
        for (let n = 0; n < 300; n++) {
            const cursor = n * 97 % (rows.length - pageSize + 1);
            const t = performance.now();
            const page = list.all(id, cursor, pageSize);
            read.push(performance.now() - t);
            assert.equal(page.length, pageSize);
            page.forEach((record, j) => assert.equal(record.summary_enc, rows[cursor + j].summary));
        }
        assert.equal(db.prepare("SELECT snapshot_enc FROM loop_run WHERE id=?").get(id).snapshot_enc, rows.at(-1).snapshot);
        const query = "SELECT iteration,summary_enc,detail_enc FROM loop_result " +
            (separate ? "JOIN loop_detail USING(run_id,iteration) " : "") + "WHERE run_id=? ORDER BY iteration";
        let count = 0;
        for (const record of db.prepare(query).iterate(id)) {
            const row = rows[count++];
            assert.equal(record.iteration, row.i);
            assert.equal(record.summary_enc, row.summary);
            assert.equal(record.detail_enc, row.detail);
        }
        assert.equal(count, rows.length);
        assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
        assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
        return {layout, settings, bytes, walBytes, writeMs, flushMs, ops: Math.round(rows.length * 1000 / writeMs),
            write: stats(write), pageSize, read: stats(read), verified: count};
    } finally {
        db?.close();
        rmSync(dir, {recursive: true, force: true});
    }
}
for (const [body, count] of [[128, 1200], [1024, 1000], [192 * 1024, 240]]) {
    const rows = Array.from({length: count}, (_, j) => ({
        i: j + 1, summary: fixture(180, j + 1), detail: fixture(body + 640, j + 1), snapshot: fixture(480, j + 1),
    }));
    const keys = Object.keys(layouts);
    for (const [index, order] of [keys, keys.toReversed(), keys.slice(2).concat(keys.slice(0, 2))].entries()) {
        for (const layout of order) {
            console.log(JSON.stringify({round: index + 1, body, ...measure(layout, rows)}));
        }
    }
}
