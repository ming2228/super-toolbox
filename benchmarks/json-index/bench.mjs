import {orders} from './price.mjs'
const prices=process.argv[3]==='price'
import {createRequire} from 'node:module'
import {readFileSync,writeFileSync,openSync,closeSync,writeSync,unlinkSync,mkdtempSync,rmdirSync} from 'node:fs'
import {execFileSync,spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'
const {chromium}=createRequire(import.meta.url)('playwright-core')
const d=process.argv[2],tmp=mkdtempSync(d+'/fixture-'),path=tmp+'/orders.json',M=1048576
const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return [...b]}
const row=(i,n)=>[...u32(i),...u32(n),...u32(8),1]
function generate(size,big){
 const f=openSync(path,'wx')
 const head='[{"id":10000000,"price":99.85,"name":"商品😀","tags":["A","B"],"info":{"shop":123},"valid":true,"note":"a\\n\\u4f60","content":"'
 const unit='中😀\\uD83D\\uDE00x'
 const reps=big?300*M/20:0
 const chunk=Buffer.from(unit.repeat(32768))
 writeSync(f,head)
 for(let j=0;j<reps;j+=32768)writeSync(f,chunk,0,Math.min(reps-j,32768)*20)
 const first=Buffer.byteLength(head)+reps*20+2
 writeSync(f,'"}')
 const n=Math.floor((size-first-1)/800)
 const record=','+head.slice(1)+'x'.repeat(800-Buffer.byteLength(head)-2)+'"}'
 assert.equal(Buffer.byteLength(record),800)
 const buf=Buffer.from(record.repeat(1024))
 for(let j=0;j<n;j+=1024){
 const count=Math.min(n-j,1024)
 for(let k=0;k<count;k++)buf.write(String(10000001+j+k),k*800+7)
 writeSync(f,buf,0,count*800)
 }
 writeSync(f,' '.repeat(size-first-n*800-1)+']');closeSync(f)
 return {size,n:n+1,first:row(1,first-1),last:row(first+(n-1)*800+1,799),long:big?[Buffer.byteLength(head)-1,20*reps+2,12*reps,6*reps,4*reps].flatMap(u32):[]}
}
const browser=await chromium.launch({channel:'chrome',headless:true})
const cdp=await browser.newBrowserCDPSession()
console.log(browser.version())
const wasm=readFileSync(d+(prices?'/price.wasm':'/index.wasm')).toString('base64'),src=readFileSync(prices?'price-worker.js':'worker.js','utf8')
async function chrome(last){
 const page=await browser.newPage()
 await page.setContent('<input type=file>')
 await page.locator('input').setInputFiles(path)
 await page.evaluate(({src,wasm,last})=>{
 const file=document.querySelector('input').files[0]
 window.run=()=>new Promise((resolve,reject)=>{
 if(file.size<=10*1048576)return resolve(null)
 const w=new Worker(URL.createObjectURL(new Blob([src],{type:'text/javascript'})))
 w.onerror=e=>reject(Error(e.message))
 w.onmessage=e=>e.data?.error?reject(Error(e.data.error)):resolve(e.data)
 w.postMessage({file,last,wasm:Uint8Array.fromBase64(wasm)})
 })
 },{src,wasm,last})
 const pids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.filter(p=>p.type==='renderer').map(p=>p.id)
 const sample=()=>execFileSync('ps',['-o','pid=,rss=','-p',pids.join(',')],{encoding:'utf8'}).trim().split('\n').map(l=>l.trim().split(/\s+/).map(Number))
 const base=new Map(sample()),peak=new Map(base)
 const tick=()=>{for(const [pid,v] of sample())if(v>peak.get(pid))peak.set(pid,v)}
 const timer=setInterval(tick,30)
 let result
 try{result=await page.evaluate(()=>window.run());tick()}finally{clearInterval(timer);await page.close()}
 const [pid,v]=[...peak].sort(([a,x],[b,y])=>y-base.get(b)-x+base.get(a))[0]
 return {result,rssKiB:[base.get(pid),v,v-base.get(pid)]}
}
try{
if(prices){
 const expected=orders(path)
 for(const last of [1,4]){
   for(let i=0;i<3;i++){
     const run=spawnSync('/usr/bin/time',['-l',d+'/price',path,String(last)],{encoding:'utf8'})
     if(run.status)throw Error(run.stderr)
     const native=JSON.parse(run.stdout)
     const web=await chrome(last)
     for(const rows of [native,web.result]){
       assert.equal(rows.length,last+1)
       rows.forEach((r,j)=>assert.equal(r[1],j?expected:500000))
     }
     console.log(JSON.stringify({native,peakBytes:Number(run.stderr.match(/(\d+)\s+maximum resident/)[1]),web}))
   }
 }
}else for(const [size,big,times] of [[10*M-1,false,1],[10*M,false,1],[10*M+1,false,1],[400*M,false,3],[400*M,true,3]]){
 const expected=generate(size,big)
 console.log('sample',JSON.stringify(expected))
 for(let i=0;i<times;i++){
 const run=spawnSync('/usr/bin/time',['-l',d+'/native',path],{encoding:'utf8'})
 if(run.status)throw Error(run.stderr)
 const native=JSON.parse(run.stdout)
 const web=await chrome()
 console.log(JSON.stringify({native,peakBytes:Number(run.stderr.match(/(\d+)\s+maximum resident/)[1]),web}))
 for(const r of [native,web.result]){
 if(size<=10*M){assert.equal(r,null);continue}
 assert.deepEqual(r[1].slice(0,3),[size,13*expected.n,expected.long.length])
 assert.deepEqual(r.slice(2,5),[expected.first,expected.last,expected.long])
 }
 }
 unlinkSync(path)
}
} finally {await browser.close();try{unlinkSync(path)}catch{}rmdirSync(tmp)}
