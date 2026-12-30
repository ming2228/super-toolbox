import fs from 'node:fs'
import {orders} from './price.mjs'
import assert from 'node:assert/strict'
const d=process.argv[2],n=500000,size=400*1048576
const input=d+'/varied.json'
const names=['橙子','Apple','香蕉','😀','é','草莓','𐀀','Z']
const dict=Array.from({length:100000},(_,i)=>names[i%8]+'-'+i.toString().padStart(6,'0'))
const codes=new Uint32Array(n)
const fd=fs.openSync(input,'wx')
let buf=''
for(let i=0;i<n;i++){
 const code=i*7919%dict.length
 codes[i]=code
 const name=JSON.stringify(dict[code]).replace('😀','\\uD83D\\uDE00').replace('橙','\\u6a59')
 const start=(i===0?'[':',')+'{"id":'+i+',"data":{"lines":[{"name":'+name+'}]},"padding":"'
 const len=Math.floor((i+1)*(size-1)/n)-Math.floor(i*(size-1)/n)
 buf+=start+'x'.repeat(len-2-Buffer.byteLength(start))+'"}'
 if(i%1024===1023){fs.writeSync(fd,buf);buf=''}
}
fs.writeSync(fd,buf+']');fs.closeSync(fd)
assert.equal(fs.statSync(input).size,size)
const bytes=dict.map(v=>Buffer.from(v))
const indices=Uint32Array.from(codes,(_,i)=>i)
indices.sort((a,b)=>bytes[codes[a]].compare(bytes[codes[b]])||a-b)
fs.writeFileSync(d+'/ordered.bin',indices)
assert.equal(orders(d+'/orders.json'),249975)
