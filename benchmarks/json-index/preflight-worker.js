import {wrapper} from './fallback.mjs'
const encode=new TextEncoder(),decode=new TextDecoder('utf-8',{fatal:true})
async function query({file,spec,module}){
 const t=()=>performance.now(),times=[]
 let start=t()
 const {instance:{exports:e}}=await WebAssembly.instantiate(await (await fetch('/preflight.wasm')).arrayBuffer())
 function run(step,b){
   if(b){const p=e.input(b.length);new Uint8Array(e.memory.buffer,p,b.length).set(b)}
   const n=e.run(step)
   if(n<0)throw Error(decode.decode(new Uint8Array(e.memory.buffer,e.output(0),-n)))
   return n
 }
 run(0,encode.encode(JSON.stringify(spec)))
 let bytes,buffer=new ArrayBuffer(131072)
 for(const step of [1,3]){
   const reader=file.stream().getReader({mode:'byob'})
   while(true){
     const {value,done}=await reader.read(new Uint8Array(buffer))
     buffer=value.buffer
     if(done)break
     const n=run(step,value)
     if(n){
       const source=decode.decode(new Uint8Array(e.memory.buffer,e.output(3),n))
       const code=wrapper(spec,e.output(5),e.output(4))
       let result
       if(module){
         const {loadProgram,wasiScript}=await import('../../client/src/components/jsonEditor/wasiScript.ts')
         bytes??=await (await fetch('/'+module)).arrayBuffer()
         result=wasiScript(await loadProgram(spec.lang),bytes,code,source,[])
       }else if(spec.lang==='lua'){
         const {luaScript}=await import('../../client/src/components/jsonEditor/luaScript.ts')
         result=await luaScript(code,source,[])
       }else{
         const {quickScript}=await import('../../client/src/components/jsonEditor/quickScript.ts')
         result=await quickScript(spec.lang,code,source,[])
       }
       run(4,encode.encode(result))
     }
   }
   if(step===1)run(2)
   times.push(t()-start);start=t()
 }
 run(5)
 times.push(t()-start)
 postMessage({times,linear:e.memory.buffer.byteLength,rows:e.output(2),fallback:e.output(6)})
 onmessage=async({data:{expected}})=>{
   try{
     const want=expected==='orders'?new Uint32Array(await (await fetch('/order-ref.bin')).arrayBuffer()):expected==='large'?new Uint32Array(await (await fetch('/ordered.bin')).arrayBuffer()):expected
     const actual=new Uint32Array(e.memory.buffer,e.output(1),e.output(2))
     if(actual.length!==want.length)throw Error('length mismatch')
     const i=actual.findIndex((v,i)=>v!==want[i])
     if(i!==-1)throw Error('row '+i+': '+actual[i]+' vs '+want[i])
     postMessage(true)
   }catch(e){postMessage({error:String(e)})}
 }
}
onmessage=({data})=>query(data).catch(e=>postMessage({error:String(e)+' '+e.stack}))
