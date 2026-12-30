// Independent integer-cent predicate, ID is the original ordinal in price.mjs.
import fs from 'node:fs'
import assert from 'node:assert/strict'
const ids=Array.from({length:500000},(_,i)=>i)
 .filter(i=>i%5!==0)
 .sort((a,b)=>a%97-b%97||a-b)
assert.equal(ids.length,400000)
fs.writeFileSync(process.argv[2]+'/order-ref.bin',Uint32Array.from(ids))
