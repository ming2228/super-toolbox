import {compact,expr} from './compact.mjs'
import {createRequire} from 'node:module'
import {readFileSync,readdirSync,existsSync,statSync} from 'node:fs'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {resolve} from 'node:path'
import {createServer} from 'node:http'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {orders} from './price.mjs'
import {predicates} from './predicates.mjs'
const [d,mode,...only]=process.argv.slice(2),dir=process.env.SUPER_TOOLBOX_WASI_DIR,path=d+'/six-orders.json'
const variant=process.env.FILTER_MODE||'before'
assert(['fast','compact','reuse','before'].includes(variant))
const opt=variant!=='before'
const modules={python:'python-3.11.3.wasm',php:'php-cgi-8.2.0.wasm',ruby:'ruby-3.2.0.wasm'}
const manifest=readFileSync('../../client/src/components/jsonEditor/scriptRuntimes.ts','utf8')
for(const name of Object.values(modules)){
 const bytes=readFileSync(dir+'/'+name)
 assert(manifest.split('\n').some(line=>line.includes(name)&&line.includes(createHash('sha256').update(bytes).digest('hex'))))
}
if(!existsSync(path))assert.equal(orders(path),249975)
assert.equal(statSync(path).size,419430400)
function verify({bits,...stats}){
 assert.equal(bits.length,500000)
 let n=0
 for(let i=0;i<500000;i++){
   assert.equal(bits[i],i*7919%20000>10000?'1':'0')
   if(bits[i]==='1')n++
 }
 assert.equal(n,249975)
 return {...stats,n}
}
function rss(pids){
 const vals=new Map()
 const lines=execFileSync('ps',pids?['-o','pid=,rss=','-p',pids.join(',')]:['-axo','pid=,ppid=,rss='],{encoding:'utf8'})
 for(const line of lines.trim().split('\n')){
 const a=line.trim().split(/\s+/).map(Number)
 vals.set(a[0],pids?a[1]:a.slice(1))
 }
 return vals
}
async function native(language,code){
 const header=JSON.stringify({language,code,source:'"'}).slice(0,-2)
 const base=[path,resolve('../../rust-server/target/package/super-toolbox-server'),dir]
 const args=opt?[JSON.stringify({language,code:compact[language],source:''}).slice(0,-2),language,variant,expr[language]]:[header,modules[language]?'100000':'20000']
 const proc=spawn(d+(opt?'/opt':'/six'),[...base,...args])
 const chunks=[];let peak=0,child=0
 proc.stdout.on('data',c=>chunks.push(c))
 proc.stderr.pipe(process.stderr)
 const timer=setInterval(()=>{
   const mem=rss(),main=mem.get(proc.pid)?.[1]??0
   let sub=0
   for(const [ppid,kb] of mem.values())if(ppid===proc.pid)sub+=kb
   peak=Math.max(peak,main+sub);child=Math.max(child,sub)
 },50)
 try{assert.equal((await once(proc,'close'))[0],0)}finally{clearInterval(timer)}
 const raw=Buffer.concat(chunks)
 if(variant==='fast'){
   const at=raw.indexOf(10), bitmap=raw.subarray(at+1)
   assert.equal(bitmap.length,62500)
   const bits=Array.from({length:500000},(_,i)=>(bitmap[i>>3]>>(i&7))&1).join('')
   return verify({bits,times:JSON.parse(raw.subarray(0,at)),peak,child})
 }
 const [times,...rows]=raw.toString().trim().split('\n')
 let bits=''
 for(const row of rows.filter(v=>v&&v!=='ready')){
 const r=JSON.parse(row)
 if(r.error)throw Error(r.error)
 bits+=JSON.parse(r.result)
 }
 return verify({bits,times:JSON.parse(times),peak,child,batches:rows.filter(x=>x==='ready').length})
}
async function run(fn){
 for(const [language,code] of Object.entries(predicates)){
 if(only.length&&!only.includes(language))continue
 try{console.log(JSON.stringify({language,...await fn(language,code)}))}catch(e){console.error(language,String(e).slice(0,450));process.exitCode=1}
 }
}
if(mode==='native')await run(native)
if(mode==='web'){
 const allowed=new Map(readdirSync(d+'/web').map(n=>['/'+n,d+'/web/'+n]))
 allowed.set('/six.wasm',d+(opt?'/opt.wasm':'/six.wasm'))
 for(const n of Object.values(modules))allowed.set('/'+n,dir+'/'+n)
 const srv=createServer((req,res)=>{
 const url=req.url.split('?')[0]
 if(url==='/'){res.setHeader('Content-Type','text/html');return res.end('<input type=file>')}
 if(!allowed.has(url)){res.statusCode=404;return res.end()}
 res.setHeader('Content-Type',url.endsWith('.js')?'text/javascript':'application/wasm')
 res.end(readFileSync(allowed.get(url)))
 })
 srv.listen(0,'127.0.0.1');await once(srv,'listening')
 const {chromium}=createRequire(import.meta.url)('playwright-core')
 const browser=await chromium.launch({channel:'chrome',headless:true})
 const cdp=await browser.newBrowserCDPSession()
 try{await run(async lang=>{
 const page=await browser.newPage()
 try{
 await page.goto('http://127.0.0.1:'+srv.address().port)
 await page.locator('input').setInputFiles(path)
 const pids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.filter(p=>p.type==='renderer').map(p=>p.id)
 const before=rss(pids)
 let peak=0,total=0
 const tick=()=>{for(const [pid,kb] of rss(pids)){if(kb-before.get(pid)>peak){peak=kb-before.get(pid);total=kb}}}
 const timer=setInterval(tick,40)
 try{
 const r=await page.evaluate(({lang,module,variant})=>new Promise((resolve,reject)=>{
 const w=new Worker('/six-worker.js',{type:'module'})
 w.onerror=e=>reject(Error(e.message))
 w.onmessage=e=>resolve(e.data)
 w.postMessage({file:document.querySelector('input').files[0],lang,module,variant})
 setTimeout(()=>reject(Error('benchmark timeout')),120000)
 }),{lang,module:modules[lang],variant})
 tick()
 if(r.error)throw Error(r.error)
 if(r.bitmap){
   const bitmap=Buffer.from(r.bitmap,'base64')
   assert.equal(bitmap.length,62500)
   r.bits=Array.from({length:500000},(_,i)=>(bitmap[i>>3]>>(i&7))&1).join('')
   delete r.bitmap
 }
 return verify({...r,peak,total})
 }finally{clearInterval(timer)}
 }finally{await page.close()}
 })}finally{await browser.close();srv.close()}
}
