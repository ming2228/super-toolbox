onmessage = async ({data:{file,wasm}}) => {
 const block=1<<20
 if(file.size<=10*block) return postMessage(null)
 const start=performance.now()
 const {instance:{exports:e}}=await WebAssembly.instantiate(wasm)
 const ptr=e.input()
 const ready=performance.now()
 const reader=file.stream().getReader({mode:'byob'})
 let buf=new ArrayBuffer(block)
 while(true){
   const {value,done}=await reader.read(new Uint8Array(buf))
   if(done)break
   new Uint8Array(e.memory.buffer,ptr,value.byteLength).set(value)
   e.feed(ptr,value.byteLength)
   buf=value.buffer
 }
 const end=performance.now()
 const off=e.stats(),mem=e.memory.buffer
 const [size,n,l,cap,lc,b,p,q]=new Uint32Array(mem,off,8)
 const bytes=(at,len)=>Array.from(new Uint8Array(mem,at,len))
 postMessage([end-start,[size,n,l,cap,lc,b],bytes(p,13),bytes(p+n-13,13),bytes(q,l),mem.byteLength,ready-start])
}
