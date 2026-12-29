import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

for (const suite of process.argv.slice(2)) {
  const groups = new Map()
  const rows = readFileSync(new URL(suite + '.jsonl', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  for (const row of rows) {
    const label = [row.kind, row.lanes, row.writes].join('/')
    if (!groups.has(label)) groups.set(label, {})
    const modes = groups.get(label)
    ;(modes[row.mode] ??= []).push(row)
  }
  const median = (list, k) => list.map((r) => r[k]).sort((a, b) => a - b)[Math.floor(list.length / 2)]
  for (const [label, g] of groups) {
    for (const mode of suite === 'layout' ? 'BD' : 'ABCD') {
      assert.equal(g[mode]?.length, ['main', 'layout'].includes(suite) ? 3 : 1, label + mode)
    }
    const ratio = median(g.D, 'ops') / median(g.B, 'ops')
    console.log(label + ' D/B ' + ratio.toFixed(3))
    console.table(
      Object.entries(g)
        .sort()
        .map(([mode, r]) => ({
          mode,
          ops: median(r, 'ops'),
          range: [Math.min(...r.map((x) => x.ops)), Math.max(...r.map((x) => x.ops))].join('–'),
          p99: median(r, 'p99'),
          cpuMs: median(r, 'cpuMs'),
          rssMiB: Math.round(median(r, 'rssKiB') / 1024),
          fileMiB: Math.round(median(r, 'bytes') / 1024 ** 2),
          retries: r.reduce((s, x) => s + x.retries, 0),
        })),
    )
  }
}
