import {compact,expr} from './compact.mjs'
import {predicates} from './predicates.mjs'
onmessage=async ({data:{file,lang,module,variant}})=>{
 try{
 const t=()=>performance.now(),times=[]
 let start=t()
 const {instance:{exports:e}}=await WebAssembly.instantiate(await (await fetch('/six.wasm')).arrayBuffer())
 const ptr=e.input()
 let buf=new ArrayBuffer(1048576)
 for(let stage=0;stage<2;stage++){
   e.begin(stage)
   const reader=file.stream().getReader({mode:'byob'})
   while(true){
     const {value,done}=await reader.read(new Uint8Array(buf))
     buf=value.buffer
     if(done)break
     new Uint8Array(e.memory.buffer,ptr,value.byteLength).set(value)
     e.feed(stage,ptr,value.byteLength)
   }
   times.push(t()-start);start=t()
 }
 if(variant==='fast'){
   const input=new TextEncoder().encode(lang+'\n'+expr[lang])
   new Uint8Array(e.memory.buffer,ptr,input.length).set(input)
   const at=e.fast(ptr,input.length)
   if(!at)throw Error('unsupported projection')
   times.push(0,t()-start)
   const bitmap=new Uint8Array(e.memory.buffer,at,62500).toBase64()
   return postMessage({times,bitmap,linear:e.memory.buffer.byteLength})
 }
 const opt=variant==='compact'||variant==='reuse'
 const offset=opt?e.compact():e.project()
 const packed=new TextDecoder(opt?'utf-16le':'utf-8').decode(new Uint8Array(e.memory.buffer,offset,opt?1000000:3000000))
 times.push(t()-start);start=t()
 let bits="",batches=0
 const bytes=module?await (await fetch("/"+module)).arrayBuffer():null
 let width=variant==='reuse'?Math.min(500000,Math.floor(2097152/4)):opt?125000:module?600000:120000
 for(let i=0;i<packed.length;){
 const began=t()
 const end=Math.min(i+width,packed.length)
 const groups=[]
 if(opt)for(let j=i;j<end;j+=2048)groups.push(packed.slice(j,Math.min(j+2048,end)))
 const source=JSON.stringify(opt?groups:packed.slice(i,end))
 let result
 const code=opt?compact[lang]:predicates[lang]
 if(module){
   const {loadProgram,wasiScript}=await import('../../client/src/components/jsonEditor/wasiScript.ts')
   JSON.parse(source)
   result=wasiScript(await loadProgram(lang),bytes,code,source,[])
 }else if(lang==='lua'){
   const {luaScript}=await import('../../client/src/components/jsonEditor/luaScript.ts')
   result=await luaScript(code,source,[])
 }else{
   const {quickScript}=await import('../../client/src/components/jsonEditor/quickScript.ts')
   result=await quickScript(lang,code,source,[])
 }
 bits+=JSON.parse(result)
 batches++
 i=end
 if(opt){
    // 1 MiB bridge payload budget (three UTF-8 bytes per price plus framing).
    width=Math.max(4096,Math.min(250000,Math.floor(1048576/4),width*2,Math.floor(width*850/Math.max(1,t()-began))))
 }
 }
 times.push(t()-start)
 postMessage({times,bits,batches,linear:e.memory.buffer.byteLength})
 }catch(err){postMessage({error:String(err)+' '+err.stack})}
}
