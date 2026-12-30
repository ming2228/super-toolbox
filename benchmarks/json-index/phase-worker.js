import {program} from './phase-oracle.mjs'
import {cases} from './phase-cases.mjs'
async function reference(lang,module){
 const bytes=module?await (await fetch('/'+module)).arrayBuffer():null
 const input=new DataView(await (await fetch('/phase.bin')).arrayBuffer())
 const common=await (await fetch('/common.json')).json()
 const code=program(lang)
 let out=''
 const width=lang==='lua'?6000:module?50000:20000
 for(let start=0;start<500000;start+=width){
   const rows=[]
   for(let i=start;i<Math.min(500000,start+width);i++)rows.push([input.getUint32(i*6,true),input.getUint16(i*6+4,true)])
   const source=JSON.stringify({rows,start,length:500000,common,expected:common.name})
   let result
   if(module){
     const {loadProgram,wasiScript}=await import('../../client/src/components/jsonEditor/wasiScript.ts')
     result=wasiScript(await loadProgram(lang),bytes,code,source,[])
   }else if(lang==='lua'){
     const {luaScript}=await import('../../client/src/components/jsonEditor/luaScript.ts')
     result=await luaScript(code,source,[])
   }else{
     const {quickScript}=await import('../../client/src/components/jsonEditor/quickScript.ts')
     result=await quickScript(lang,code,source,[])
   }
   const batch=JSON.parse(result)
   if(batch.length!==rows.length*5)throw Error('invalid result '+batch.slice(0,60))
   out+=batch
 }
 postMessage({out})
}
async function measure(lang,file){
 const t=()=>performance.now(),times=[]
 let start=t()
 const {instance:{exports:e}}=await WebAssembly.instantiate(await (await fetch('/phase.wasm')).arrayBuffer())
 const ptr=e.input()
 let buf=new ArrayBuffer(1048576)
 for(let stage=0;stage<2;stage++){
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
 const input=new TextEncoder().encode([lang,...cases[lang]].join('\n'))
 new Uint8Array(e.memory.buffer,ptr,input.length).set(input)
 e.compile(ptr,input.length)
 times.push(t()-start)
 for(let i=0;i<6;i++){
    start=t();e.run(i);times.push(t()-start)
 }
 postMessage({times,linear:e.memory.buffer.byteLength})
 // Reference bytes are only loaded after memory sampling has stopped.
 onmessage=async ()=>{
   const expected=new Uint8Array(await (await fetch('/expected-'+lang)).arrayBuffer())
   const actual=new Uint8Array(e.memory.buffer,e.output(),e.size())
   if(expected.length!==actual.length)return postMessage({error:'size mismatch'})
   const diff=[0,0,0,0,0]
   for(let i=0;i<actual.length;i++)if(actual[i]!==expected[i]){
     const pos=i%14
     diff[pos===0?0:pos<5?1:pos===5?2:pos<10?3:4]++
   }
   postMessage({diff})
 }
}
onmessage=async ({data:{mode,lang,module,file}})=>{
 try{if(mode==='reference')await reference(lang,module);else await measure(lang,file)}
 catch(e){postMessage({error:String(e)+' '+e.stack})}
}
