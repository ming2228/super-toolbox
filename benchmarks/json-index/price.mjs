import {openSync,writeSync,closeSync,statSync} from 'node:fs'
import assert from 'node:assert/strict'
export function orders(path){
 const fd=openSync(path,'wx'),size=400*1048576,n=500000
 let matches=0,buf=''
 for(let i=0;i<n;i++){
   const price=((7919*i)%20000)/100
   const entry={id:i,info:{price:999,shop:123},name:'商品😀',tags:['x','y'],note:'"price":999\n',valid:true}
   const keys=Object.entries(entry)
   keys.splice(i%7,0,['price',price])
   const row=Object.fromEntries(keys)
   const length=Math.floor((i+1)*(size-1)/n)-Math.floor(i*(size-1)/n)-1
   const pad='x'.repeat(length-Buffer.byteLength(JSON.stringify({...row,content:''})))
   const text=JSON.stringify(i%2?{...row,content:pad}:{content:pad,...row})
   if(JSON.parse(text).price>100)matches++
   buf+=(i?',':'[')+text
   if(i%1024===1023){writeSync(fd,buf);buf=''}
 }
 writeSync(fd,buf+']');closeSync(fd)
 assert.equal(statSync(path).size,size)
 return matches
}
