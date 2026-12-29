// Kill only our own child after its acknowledged transaction and one uncommitted insert.
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Database } from '@tursodatabase/database/compat'
import assert from 'node:assert/strict'

function open(path, mode) {
  const db = 'AB'.includes(mode) ? new DatabaseSync(path) : new Database(path)
  db.exec('PRAGMA synchronous=FULL')
  return db
}

if (process.send) {
  const { path, mode } = (await once(process, 'message'))[0]
  const db = open(path, mode)
  const journal = mode === 'D' ? 'mvcc' : 'wal'
  assert.equal(db.prepare('PRAGMA journal_mode=' + journal).get().journal_mode, journal)
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2)
  db.exec('CREATE TABLE results(id INTEGER PRIMARY KEY, v TEXT)')
  db.exec('CREATE TABLE snapshots(id INTEGER PRIMARY KEY, completed INTEGER)')
  db.exec('INSERT INTO snapshots VALUES(1,0)')
  const begin = mode === 'D' ? 'BEGIN CONCURRENT' : 'BEGIN'
  const batch = 'BD'.includes(mode) ? 32 : 1
  const insert = db.prepare('INSERT INTO results VALUES(?,?)')
  for (let i = 1; i <= 1024; i += batch) {
    db.exec(begin)
    for (let j = i; j < i + batch; j++) insert.run(j, 'row' + j)
    db.exec('UPDATE snapshots SET completed=' + (i + batch - 1))
    db.exec('COMMIT')
  }
  db.exec(begin)
  insert.run(1025, 'pending')
  db.exec('UPDATE snapshots SET completed=1025')
  process.send('ready')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000)
} else {
  for (const mode of 'ABCD') {
    const dir = mkdtempSync(join(tmpdir(), 'toolbox-recover-'))
    const path = join(dir, 'bench.db')
    const child = fork(new URL(import.meta.url))
    const exit = once(child, 'exit')
    child.send({ mode, path })
    assert.equal(await Promise.race([once(child, 'message').then(([msg]) => msg), exit]), 'ready')
    child.kill('SIGKILL')
    assert.equal((await exit)[1], 'SIGKILL')
    const db = open(path, mode)
    assert.equal(db.prepare('SELECT completed FROM snapshots').get().completed, 1024)
    const rows = db.prepare('SELECT * FROM results ORDER BY id').all()
    assert.equal(rows.length, 1024)
    rows.forEach(({ id, v }, i) => assert.deepEqual([id, v], [i + 1, 'row' + (i + 1)]))
    db.close()
    rmSync(dir, { recursive: true })
    console.log(JSON.stringify({ mode, committed: 1024, uncommitted: 0, snapshot: 1024 }))
  }
}
