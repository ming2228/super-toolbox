// Link original-language F4 truth values and S1 keys from phase-test.mjs
// to the combined query checked by the generic engine.
import fs from 'node:fs'
import assert from 'node:assert/strict'
import {langs} from './preflight-cases.mjs'
const d=process.argv[2],expected=fs.readFileSync(d+'/order-ref.bin')
for(const lang of langs){
 const bytes=fs.readFileSync(d+'/expected-'+lang)
 assert.equal(bytes.length,14*500000)
 const ids=[]
 for(let i=0;i<500000;i++)if(bytes[14*i]&8)ids.push(i)
 ids.sort((a,b)=>bytes.readUInt32LE(14*a+1)-bytes.readUInt32LE(14*b+1)||a-b)
 assert(Buffer.from(Uint32Array.from(ids).buffer).equals(expected))
 console.log(lang,ids.length)
}
