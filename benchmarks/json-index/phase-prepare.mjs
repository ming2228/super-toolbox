import {orders} from './price.mjs'
import fs from 'node:fs'
import assert from 'node:assert/strict'
const d=process.argv[2],path=d+'/phase.json',n=500000
if(!fs.existsSync(path))assert.equal(orders(path),249975)
const size=fs.statSync(path).size
assert.equal(size,400*1048576)
// Independently decode each real row with JSON.parse using the generator's
// known byte boundaries. Verify the constants before dictionary encoding.
const fd=fs.openSync(path,'r'),buf=Buffer.alloc(1024*1024),cols=Buffer.alloc(n*6)
let common
const at=i=>Math.floor(i*(size-1)/n)
for(let base=0;base<n;base+=1024){
 const end=Math.min(n,base+1024),len=at(end)-at(base)
 assert.equal(fs.readSync(fd,buf,0,len,at(base)),len)
 for(let i=base;i<end;i++){
   const {price,id,valid,name,tags,info}=JSON.parse(buf.toString('utf8',at(i)-at(base)+1,at(i+1)-at(base)))
   common??={valid,name,tags,info:{shop:info.shop}}
   assert.deepEqual({valid,name,tags,info:{shop:info.shop}},common)
   const cents=Math.round(price*100)
   assert.equal(price,cents/100)
   cols.writeUInt32LE(id,i*6);cols.writeUInt16LE(cents,i*6+4)
 }
}
fs.closeSync(fd)
fs.writeFileSync(d+'/phase.bin',cols)
fs.writeFileSync(d+'/common.json',JSON.stringify(common))
