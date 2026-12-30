import fs from 'node:fs'
import {spawn,spawnSync,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {createServer} from 'node:http'
import assert from 'node:assert/strict'
import {tests} from './preflight-cases.mjs'
import {wrapper} from './fallback.mjs'
const [d,host,mode,...only]=process.argv.slice(2)
const dir=process.env.SUPER_TOOLBOX_WASI_DIR
const modules={python:'python-3.11.3.wasm',php:'php-cgi-8.2.0.wasm',ruby:'ruby-3.2.0.wasm'}
const manifest=fs.readFileSync('../../client/src/components/jsonEditor/scriptRuntimes.ts','utf8')
for(const n of Object.values(modules)){
 const sha=createHash('sha256').update(fs.readFileSync(dir+'/'+n)).digest('hex')
 assert(manifest.split('\n').some(line=>line.includes(n)&&line.includes(sha)))
}
function original(spec,line){
 const [,len,obj,source]=line.match(/^\?(\d+) (true|false) (.*)$/s)
 const code=wrapper(spec,obj==='true',Number(len))
 const proc=spawnSync('../../rust-server/target/package/super-toolbox-server',['--super-toolbox-mcp-quickjs'],{
   env:{SUPER_TOOLBOX_MCP_QUICKJS_WORKER:'1',SUPER_TOOLBOX_WASI_DIR:dir},
   input:JSON.stringify({language:spec.lang,code,source}),encoding:'utf8',timeout:15000,maxBuffer:16777216})
 if(proc.status!==0)throw Error(proc.error||proc.stderr)
 const response=JSON.parse(proc.stdout.replace(/^ready\n/,''))
 if(response.error)throw Error(response.error)
 return response.result
}
async function native({file,spec,expected}){
 const proc=spawn('/usr/bin/time',['-l',d+'/target/release/json-preflight',file,JSON.stringify(spec)])
 const done=once(proc,'close')
 let stats,buf=Buffer.alloc(0),errors='',parts=[]
 proc.stderr.on('data',c=>errors+=c)
 try{
 for await (const c of proc.stdout){
   if(stats){parts.push(c);continue}
   buf=Buffer.concat([buf,c])
   const nl=buf.indexOf(10)
   if(nl<0)continue
   const line=buf.toString('utf8',0,nl)
   buf=buf.subarray(nl+1)
   if(line.startsWith('?'))proc.stdin.write(original(spec,line)+'\n')
   else{
     const at=line.lastIndexOf(' ')
     stats={times:JSON.parse(line.slice(1,at)),fallback:Number(line.slice(at+1))}
     parts.push(buf)
   }
 }
 const [rc]=await done
 if(rc!==0||!stats)throw Error(errors.slice(0,400))
 const want=expected==='orders'?fs.readFileSync(d+'/order-ref.bin'):expected==='large'?fs.readFileSync(d+'/ordered.bin'):Buffer.from(Uint32Array.from(expected).buffer)
 const actual=Buffer.concat(parts)
 assert(actual.equals(want),'permutation mismatch')
 return {...stats,rows:actual.length/4,peak:Number(errors.match(/(\d+)\s+maximum resident/)[1])/1048576}
 }finally{proc.stdin.end()}
}
let browser,server,cdp
async function boot(){
 const paths=new Map(fs.readdirSync(d+'/web').map(n=>['/'+n,d+'/web/'+n]))
 for(const n of Object.values(modules))paths.set('/'+n,dir+'/'+n)
 paths.set('/order-ref.bin',d+'/order-ref.bin')
 paths.set('/ordered.bin',d+'/ordered.bin')
 paths.set('/preflight.wasm',d+'/target/wasm32-unknown-unknown/release/json_preflight.wasm')
 server=createServer((req,res)=>{
 const url=req.url.split('?')[0]
 if(url==='/'){res.setHeader('Content-Type','text/html');return res.end('<input type=file>')}
 if(!paths.has(url)){res.statusCode=404;return res.end()}
 res.setHeader('Content-Type',url.endsWith('.js')?'text/javascript':'application/octet-stream')
 res.end(fs.readFileSync(paths.get(url)))
 })
 server.listen(0,'127.0.0.1');await once(server,'listening')
 const {chromium}=createRequire(import.meta.url)('playwright-core')
 browser=await chromium.launch({channel:'chrome',headless:true})
 cdp=await browser.newBrowserCDPSession()
}
async function web({spec,file,expected}){
 const page=await browser.newPage()
 try{
 await page.goto('http://127.0.0.1:'+server.address().port)
 await page.locator('input').setInputFiles(file)
 const pids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.filter(p=>p.type==='renderer').map(p=>p.id)
 const sample=()=>execFileSync('ps',['-o','pid=,rss=','-p',pids.join(',')],{encoding:'utf8'}).trim().split('\n').map(l=>l.trim().split(/\s+/).map(Number))
 const base=new Map(sample())
 let peak=0,r
 const tick=()=>{for(const [p,kb] of sample())if(base.has(p))peak=Math.max(peak,(kb-base.get(p))/1024)}
 const timer=mode!=='small'?setInterval(tick,40):null
 try{
 r=await page.evaluate(input=>{
   const w=new Worker('/preflight-worker.js',{type:'module'})
   window.send=msg=>new Promise((resolve,reject)=>{
     w.onerror=e=>reject(Error(e.message))
     w.onmessage=e=>e.data.error?reject(Error(e.data.error)):resolve(e.data)
     w.postMessage(msg)
     setTimeout(()=>{w.terminate();reject(Error('timeout'))},120000)
   })
   return send({...input,file:document.querySelector('input').files[0]})
 },{spec,module:modules[spec.lang]})
 tick()
 }finally{clearInterval(timer)}
 await page.evaluate(expected=>send({expected}),expected)
 return {...r,peak}
 }finally{await page.close()}
}
try{
 if(host==='web')await boot()
 for(const test of tests(mode)){
 const {name,spec,input}=test
 if(only.length&&!only.includes(spec.lang))continue
 test.file=d+'/'+(test.file||'small-'+host+'.json')
 if(input)fs.writeFileSync(test.file,input)
 try{
 const result=await (host==='web'?web:native)(test)
 assert.equal(result.fallback,test.fallback||0,'unexpected engine path')
 console.log(JSON.stringify({name,lang:spec.lang,...result}))
 }catch(e){console.error('FAIL',name,spec.lang,String(e).slice(0,300));process.exitCode=1}
 }
}finally{await browser?.close();server?.close()}
