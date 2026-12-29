import { DatabaseSync } from 'node:sqlite'
import { Database } from '@tursodatabase/database/compat'
import { Worker, workerData, isMainThread, parentPort } from 'node:worker_threads'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import assert from 'node:assert/strict'

function open(path, mode, init = false) {
  const db = 'AB'.includes(mode) ? new DatabaseSync(path) : new Database(path)
  const journal = mode === 'D' ? 'mvcc' : 'wal'
  if (init) db.prepare('PRAGMA journal_mode=' + journal).all()
  db.exec('PRAGMA synchronous=FULL')
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2)
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, journal)
  return db
}
function seal(key, value) {
  const iv = randomBytes(12),
    c = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([c.update(JSON.stringify(value)), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
}
function unseal(key, text) {
  const b = Buffer.from(text, 'base64'),
    c = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
  c.setAuthTag(b.subarray(12, 28))
  return JSON.parse(Buffer.concat([c.update(b.subarray(28)), c.final()]).toString())
}
const event = 'x'.repeat(128),
  detail = 'a'.repeat(1024)
const chunk = JSON.stringify({ value: 'j'.repeat(262132) })
assert.equal(chunk.length, 262144)
const pause = new Int32Array(new SharedArrayBuffer(4))
function work({ path, mode, kind, n, lanes, key, id, workers, reader, seconds }) {
  const db = open(path, mode)
  const loop = ['loop', 'cluster', 'each'].includes(kind),
    json = kind === 'json',
    mixed = kind.startsWith('mix'),
    soak = kind === 'soak'
  const batch = kind === 'each' ? 1 : kind === 'rows' ? 100 : 'BD'.includes(mode) ? (json ? 4 : 32) : 1
  const insert = db.prepare('INSERT INTO items VALUES(?,?,?)')
  const update = db.prepare('UPDATE runs SET snap=? WHERE id=?')
  const read = db.prepare('SELECT body FROM items WHERE id=?')
  const overwrite = db.prepare('UPDATE items SET body=? WHERE id=?')
  const begin = mode === 'D' ? 'BEGIN CONCURRENT' : 'BEGIN'
  const times = [],
    readTimes = []
  let writes = 0,
    reads = 0,
    retries = 0,
    tx = 0,
    max = 0
  parentPort.postMessage('ready')
  parentPort.once('message', () => {
    const start = performance.now()
    // Each lane owns its snapshot and its disjoint range of result keys.
    for (let offset = 0; soak || offset * lanes < n; offset += batch) {
      if (soak) {
        const planned = ((offset * lanes) / 2048) * 1000
        if (planned >= seconds * 1000) break
        Atomics.wait(pause, 0, 0, Math.max(0, planned + start - performance.now()))
      }
      for (let lane = id; lane < lanes; lane += workers) {
        const count = Math.min(batch, Math.ceil((n - lane) / lanes) - offset)
        if (!soak && count <= 0) continue
        if (mixed && (mode !== 'B' || reader)) {
          const ratio = kind === 'mix90' ? 9 : 1
          for (let i = 0; i < count * ratio; i++) {
            const t = performance.now()
            for (let attempt = 0; ; attempt++) {
              try {
                assert.equal(read.get(-1 - ((offset * ratio + i + lane) % 256)).body, event)
                break
              } catch (e) {
                if (!/busy|conflict|locked/i.test(e.message) || attempt >= 100) throw e
                retries++
                Atomics.wait(pause, 0, 0, Math.min(10, attempt + 1))
              }
            }
            reads++
            readTimes.push(performance.now() - t)
            max = Math.max(max, readTimes.at(-1))
          }
          if (reader) continue
        }
        const t = performance.now()
        for (let attempt = 0; ; attempt++) {
          try {
            db.exec(begin)
            for (let i = 0; i < (soak ? batch : count); i++) {
              const row = kind === 'cluster' ? lane * (n / lanes) + offset + i : (offset + i) * lanes + lane
              if (soak) overwrite.run(String(offset) + event, -1 - (row % 256))
              else if (kind === 'fixed') {
                insert.run(row, 's'.repeat(80), 'd'.repeat(1436))
                update.run('z'.repeat(56), lane)
              } else if (loop) {
                insert.run(row, seal(key, { lane, row, status: 200 }), seal(key, { row, detail }))
                update.run(seal(key, { row }), lane)
              } else insert.run(row, 'ok', json ? chunk : event)
            }
            db.exec('COMMIT')
            break
          } catch (e) {
            try {
              db.exec('ROLLBACK')
            } catch {}
            if (!/busy|conflict|locked/i.test(e.message) || attempt >= 100) throw e
            retries++
            Atomics.wait(pause, 0, 0, Math.min(10, attempt + 1))
          }
        }
        writes += soak ? batch : count
        tx++
        times.push(performance.now() - t)
      }
    }
    parentPort.postMessage({
      writes,
      reads,
      retries,
      tx,
      max,
      readTimes: Float64Array.from(readTimes),
      times: Float64Array.from(times),
    })
    parentPort.once('message', () => db.close())
  })
}
async function bench(mode, kind, n, lanes, seconds) {
  const dir = mkdtempSync(join(tmpdir(), 'toolbox-bench-')),
    path = join(dir, 'bench.db')
  const key = randomBytes(32),
    cpu = process.cpuUsage()
  const db = open(path, mode, true)
  db.exec(
    'CREATE TABLE items(id INTEGER PRIMARY KEY, summary TEXT, body TEXT); CREATE TABLE runs(id INTEGER PRIMARY KEY,snap TEXT); BEGIN',
  )
  const seed = db.prepare('INSERT INTO items VALUES(?,?,?)')
  for (let i = 1; i <= 256; i++) seed.run(-i, 'seed', event)
  for (let i = 0; i < lanes; i++) db.exec('INSERT INTO runs VALUES(' + i + ",'')")
  db.exec('COMMIT')
  const workers = mode === 'D' ? lanes : 1
  const pool = Array.from(
    { length: workers + Number(mode === 'B' && kind.startsWith('mix')) },
    (_, id) =>
      new Worker(new URL(import.meta.url), {
        workerData: {
          path,
          mode,
          kind,
          n,
          lanes,
          key,
          id: id % workers,
          workers,
          reader: id === workers,
          seconds,
        },
      }),
  )
  await Promise.all(pool.map((w) => once(w, 'message')))
  const ready = process.cpuUsage(cpu),
    start = performance.now()
  const done = Promise.all(pool.map((w) => once(w, 'message')))
  pool.forEach((w) => w.postMessage('go'))
  const results = (await done).flat()
  const ms = performance.now() - start,
    used = process.cpuUsage(cpu),
    rss = process.resourceUsage().maxRSS
  const bytes = readdirSync(dir).reduce((a, f) => a + statSync(join(dir, f)).size, 0)
  await Promise.all(
    pool.map(async (w) => {
      const p = once(w, 'exit')
      w.postMessage('close')
      assert.equal((await p)[0], 0)
    }),
  )
  db.close()
  const check = open(path, mode)
  const sum = (k) => results.reduce((s, r) => s + r[k], 0)
  const writes = sum('writes'),
    reads = sum('reads')
  if (kind !== 'soak') {
    assert.equal(writes, n)
    assert.equal(reads, kind === 'mix90' ? 9 * n : kind === 'mix50' ? n : 0)
    const row = check
      .prepare('SELECT count(*) AS cnt,min(id) AS lo,max(id) AS hi FROM items WHERE id>=0')
      .get()
    assert.deepEqual([row.cnt, row.lo, row.hi], [n, 0, n - 1])
    assert.equal(check.prepare('SELECT count(*) AS n FROM runs').get().n, lanes)
    if (kind === 'fixed') {
      assert.equal(check.prepare('SELECT count(*) AS n FROM runs WHERE snap=?').get('z'.repeat(56)).n, lanes)
      assert.equal(check.prepare('SELECT count(*) AS n FROM items WHERE summary=?').get('s'.repeat(80)).n, n)
    }
    if (['loop', 'cluster', 'each'].includes(kind)) {
      for (const { id, snap } of check.prepare('SELECT * FROM runs').all())
        assert.equal(
          unseal(key, snap).row,
          kind === 'cluster' ? (id + 1) * (n / lanes) - 1 : id + lanes * Math.floor((n - 1 - id) / lanes),
        )
      const get = check.prepare('SELECT * FROM items WHERE id=?')
      for (let i = 0; i < n; i++) {
        const item = get.get(i)
        assert.deepEqual(unseal(key, item.summary), {
          lane: kind === 'cluster' ? Math.floor(i / (n / lanes)) : i % lanes,
          row: i,
          status: 200,
        })
        assert.deepEqual(unseal(key, item.body), { row: i, detail })
      }
    } else
      assert.equal(
        check
          .prepare('SELECT count(*) AS n FROM items WHERE id>=0 AND body=?')
          .get(kind === 'json' ? chunk : kind === 'fixed' ? 'd'.repeat(1436) : event).n,
        n,
      )
  } else {
    assert.equal(writes, seconds * 2048)
    assert.equal(check.prepare('SELECT count(*) AS n FROM items').get().n, 256)
    for (const { id, body } of check.prepare('SELECT id,body FROM items').all()) {
      const batch = 'BD'.includes(mode) ? 32 : 1
      const last = writes - 256 - id - 1
      assert.equal(body, String(Math.floor(last / lanes / batch) * batch) + event)
    }
  }
  check.close()
  const times = results.flatMap((r) => Array.from(r.times)).sort((a, b) => a - b)
  const rt = results.flatMap((r) => Array.from(r.readTimes)).sort((a, b) => a - b)
  const pct = (p) => +times[Math.ceil(times.length * p) - 1].toFixed(4)
  console.log(
    JSON.stringify({
      mode,
      kind,
      lanes,
      writes,
      reads,
      tx: sum('tx'),
      ms: +ms.toFixed(2),
      ops: Math.round(((writes + reads) * 1000) / ms),
      p50: pct(0.5),
      p95: pct(0.95),
      p99: pct(0.99),
      readP99: rt[Math.ceil(rt.length * 0.99) - 1],
      maxRead: Math.max(...results.map((r) => r.max)),
      retries: sum('retries'),
      cpuMs: Math.round((used.user + used.system - ready.user - ready.system) / 1000),
      rssKiB: rss,
      bytes,
    }),
  )
  rmSync(dir, { recursive: true })
}
if (!isMainThread) work(workerData)
else {
  const [mode, kind, n, lanes, seconds] = process.argv.slice(2)
  assert.match(mode, /^[ABCD]$/)
  await bench(mode, kind, +n, +lanes, +seconds)
}
