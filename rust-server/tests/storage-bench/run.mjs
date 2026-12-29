import { spawnSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { statfsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('bench.mjs', import.meta.url))
const modes = ['ABCD', 'DCBA', 'BDAC']
const suite = process.argv[2] ?? 'main'
const cases = {
  main: [
    ['rows', 1000000],
    ['loop', 100000],
    ['fixed', 100000],
    ['mix90', 10000],
    ['mix50', 50000],
    ['json', 400],
  ],
  layout: [
    ['cluster', 100000],
    ['each', 25000],
  ],
  scale: [1, 2, 4, 8, 16, 32, 64].map((x) => ['rows', 100000, x]),
  large: [
    ['json', 2000],
    ['json', 4096],
  ],
}
if (suite === 'soak') {
  // Concurrent separate files, identical offered load. Do not use to rank peak throughput.
  await Promise.all(
    [...'ABCD'].map(async (mode) => {
      const child = spawn(process.execPath, ['--no-warnings', script, mode, 'soak', 256, 8, 600], {
        stdio: 'inherit',
      })
      if ((await once(child, 'exit'))[0] !== 0) throw Error(mode)
    }),
  )
} else {
  for (const order of suite === 'layout' ? ['BD', 'DB', 'BD'] : modes.slice(0, suite === 'main' ? 3 : 1)) {
    for (const [kind, n, lanes = 8] of cases[suite])
      for (const mode of order) {
        const { bavail, bsize } = statfsSync(tmpdir())
        if (bavail * bsize < 5 * 1024 ** 3) throw Error('Low disk space')
        const args = [mode, kind, n, lanes]
        console.error(new Date(), ...args)
        const result = spawnSync(process.execPath, ['--no-warnings', script, ...args], { stdio: 'inherit' })
        if (result.status !== 0) throw Error(args.join(' ') + ': ' + result.signal)
      }
  }
}
