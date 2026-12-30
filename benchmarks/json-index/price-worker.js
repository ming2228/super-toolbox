self.onunhandledrejection=event=>postMessage({error:String(event.reason)})
onmessage=async ({data:{file,wasm,last}})=>{
 const start=performance.now()
 const {instance:{exports:e}}=await WebAssembly.instantiate(wasm)
 const ptr=e.input(),results=[]
 let buf=new ArrayBuffer(1048576)
 for(let stage=0;stage<=last;stage++){
   const t=stage?performance.now():start
   if(stage<4){
     e.begin(stage)
     const reader=file.stream().getReader({mode:'byob'})
     while(true){
       const {value,done}=await reader.read(new Uint8Array(buf))
       if(done){buf=value.buffer;break}
       new Uint8Array(e.memory.buffer,ptr,value.byteLength).set(value)
       e.feed(stage,ptr,value.byteLength)
       buf=value.buffer
     }
   }else e.cached(100)
   const elapsed=performance.now()-t
   results.push([elapsed,e.verify(stage),e.memory.buffer.byteLength])
 }
 postMessage(results)
}
