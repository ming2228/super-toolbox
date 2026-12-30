import fs from 'node:fs'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {execFileSync,spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {cases} from './phase-cases.mjs'
const [d,mode,...only]=process.argv.slice(2)
const langs=only.length?only:Object.keys(cases),n=500000
function expected(lang,out){
 assert.equal(out.length,5*n)
 const result=Buffer.alloc(14*n),counts=[0,0,0,0]
 const keys=new Uint32Array(n)
 for(let i=0;i<n;i++){
    const mask=out.charCodeAt(5*i)-65
    assert(mask>=0&&mask<16)
    for(let j=0;j<4;j++)counts[j]+=(mask>>j)&1
    const key=Number(out.slice(i*5+1,i*5+4))
    assert(Number.isInteger(key))
    assert.equal(out[i*5+4],'1')
    result[i*14]=mask
    keys[i]=key
    result.writeUInt32LE(key,i*14+1)
    result[i*14+5]=1
 }
 // Original order breaks ties. The string keys were individually checked
 // against the same dictionary entry, so the string permutation is identity.
 const order=Array.from(keys,(_,i)=>i).sort((a,b)=>keys[a]-keys[b]||a-b)
 for(let i=0;i<n;i++){
    result.writeUInt32LE(order[i],i*14+6)
    result.writeUInt32LE(i,i*14+10)
 }
 fs.writeFileSync(d+'/expected-'+lang,result)
 return counts
}
function native(lang){
 const run=spawnSync('/usr/bin/time',['-l',d+'/phase',d+'/phase.json',[lang,...cases[lang]].join('\n')],{maxBuffer:12e6})
 if(run.status!==0)throw Error(run.stderr.toString().slice(0,900))
 const at=run.stdout.indexOf(10)
 const times=JSON.parse(run.stdout.subarray(0,at))
 const peak=Number(run.stderr.toString().match(/(\d+)\s+maximum resident/)[1])/1048576
 assert(run.stdout.subarray(at+1).equals(fs.readFileSync(d+'/expected-'+lang)))
 return {lang,times,peak}
}
async function web(){
 const modules={python:'python-3.11.3.wasm',php:'php-cgi-8.2.0.wasm',ruby:'ruby-3.2.0.wasm'}
 const manifest=fs.readFileSync('../../client/src/components/jsonEditor/scriptRuntimes.ts','utf8')
 const allowed=new Map(fs.readdirSync(d+'/web').map(n=>['/'+n,d+'/web/'+n]))
 for(const name of Object.values(modules)){
   const path=process.env.SUPER_TOOLBOX_WASI_DIR+'/'+name
   const sha=createHash('sha256').update(fs.readFileSync(path)).digest('hex')
   assert(manifest.split('\n').some(line=>line.includes(name)&&line.includes(sha)))
   allowed.set('/'+name,path)
 }
 for(const file of ['phase.wasm','common.json','phase.bin',...Object.keys(cases).map(l=>'expected-'+l)])allowed.set('/'+file,d+'/'+file)
 const server=createServer((req,res)=>{
   const url=req.url.split('?')[0]
   if(url==='/'){res.setHeader('Content-Type','text/html');return res.end('<input type=file>')}
   if(!allowed.has(url)||!fs.existsSync(allowed.get(url))){res.statusCode=404;return res.end()}
   res.setHeader('Content-Type',url.endsWith('.js')?'text/javascript':'application/octet-stream')
   res.end(fs.readFileSync(allowed.get(url)))
 })
 server.listen(0,'127.0.0.1');await once(server,'listening')
 const {chromium}=createRequire(import.meta.url)('playwright-core')
 const browser=await chromium.launch({channel:'chrome',headless:true})
 const cdp=await browser.newBrowserCDPSession()
 try{for(const lang of langs){
 const page=await browser.newPage()
 try{
   await page.goto('http://127.0.0.1:'+server.address().port)
   await page.locator('input').setInputFiles(d+'/phase.json')
   const pids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.filter(p=>p.type==='renderer').map(p=>p.id)
   const sample=()=>execFileSync('ps',['-o','pid=,rss=','-p',pids.join(',')],{encoding:'utf8'}).trim().split('\n').map(l=>l.trim().split(/\s+/).map(Number))
   let peak=0
   const base=new Map(sample())
   const tick=()=>{for(const [id,x] of sample())if(base.has(id))peak=Math.max(peak,(x-base.get(id))/1024)}
   const timer=mode==='web'?setInterval(tick,35):null
   let r
   try{
     r=await page.evaluate(input=>{
       window.w=new Worker('/phase-worker.js',{type:'module'})
       window.send=msg=>new Promise((resolve,reject)=>{
         w.onerror=e=>reject(Error(e.message))
         w.onmessage=e=>e.data.error?reject(Error(e.data.error)):resolve(e.data)
         w.postMessage(msg)
         setTimeout(()=>reject(Error('timeout')),180000)
       })
       return send({...input,file:document.querySelector('input').files[0]})
     },{mode,lang,module:modules[lang]})
     tick()
   }finally{clearInterval(timer)}
   if(mode==='reference')console.log(lang,expected(lang,r.out))
   else{
     const {diff}=await page.evaluate(()=>send('verify'))
     assert.deepEqual(diff,[0,0,0,0,0])
     console.log(JSON.stringify({lang,...r,peak,diff}))
   }
 }catch(err){console.error(lang,String(err).slice(0,450));process.exitCode=1}
 finally{await page.close()}
 }}finally{await browser.close();server.close()}
}
if(mode==='native')for(const lang of langs)console.log(JSON.stringify(native(lang)))
else await web()
