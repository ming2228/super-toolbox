import type {PipelineStats} from "./jsonPipeline.ts";

export class Stall extends Error {}

export async function timedIO<T>(work:Promise<T>,ms:number,signal?:AbortSignal,message="源文件读取超时"):Promise<T> {
	let timer:ReturnType<typeof setTimeout>|undefined;
	let abort:(()=>void)|undefined;
	try {
		const result=await Promise.race([work,new Promise<never>((_,reject)=>{
			timer=setTimeout(()=>reject(new Stall(message)),ms);
			if(signal) {
				abort=()=>reject(signal.reason);
				if(signal.aborted) abort();
				else signal.addEventListener("abort",abort,{once:true});
			}
		})]);
		signal?.throwIfAborted();
		return result;
	} finally {
		clearTimeout(timer);
		if(abort) signal?.removeEventListener("abort",abort);
	}
}

// Only complete windows escape this reader. Retrying a partial BYOB read
// cannot repeat a script, line count or write. Views expire on the next read.
export class BlobWindowReader {
	private reader?:ReadableStreamBYOBReader;
	private buffer=new ArrayBuffer(0);
	private cursor=0;
	private stalls=0;
	private fallback=false;

	private source:Blob;
	private stats:Partial<PipelineStats>;
	private progress?: (stage:string)=>void;
	private mode:"scan"|"dense"|"sparse";
	private timeout:number;

	constructor(source:Blob,stats:Partial<PipelineStats>,progress?: (stage:string)=>void,
		mode:"scan"|"dense"|"sparse"="sparse",timeout=2000) {
		this.source=source;
		this.stats=stats;
		this.progress=progress;
		this.mode=mode;
		this.timeout=timeout;
	}

	close() {
		const reader=this.reader;
		this.reader=undefined;
		if(reader) {
			// Cancellation itself may hang. Never await a broken stream.
			void reader.cancel().catch(()=>{});
			reader.releaseLock();
		}
	}

	async read(start:number,end:number,signal?:AbortSignal):Promise<Uint8Array<ArrayBuffer>> {
		signal?.throwIfAborted();
		this.progress?.(this.mode==="scan"?"扫描原文":"读取输出所需原文");
		const sparse=this.mode==="sparse";
		while(!this.fallback && (!sparse || end-start>=128*1024)) {
			if(start<this.cursor || start-this.cursor>65536) this.close();
			if(!this.reader) {
				const part=this.mode==="scan" && !start ? this.source :
					this.source.slice(start,sparse?end:this.source.size);
				try {this.reader=part.stream().getReader({mode:"byob"});}
				catch(error) {
					if(!(error instanceof TypeError)) throw error;
					this.fallback=true;
					break;
				}
				this.cursor=start;
			}
			const gap=start-this.cursor, size=end-this.cursor;
			if(this.buffer.byteLength<size) this.buffer=new ArrayBuffer(Math.ceil(size/65536)*65536);
			try {
				for(let offset=0;offset<size;) {
					const view=new Uint8Array(this.buffer,offset,size-offset);
					const reader=this.reader as {read(v:typeof view,options:{min:number}):Promise<ReadableStreamReadResult<typeof view>>};
					const {value,done}=await timedIO(reader.read(view,{min:view.length}),this.timeout,signal);
					if(!value?.length || (done && offset+value.length<size)) throw Error("源文件读取不完整");
					this.buffer=value.buffer;
					offset+=value.length;
				}
				this.cursor=end;
				return new Uint8Array(this.buffer,gap,end-start);
			} catch(error) {
				this.close();
				signal?.throwIfAborted();
				if(!(error instanceof Stall)) throw error;
				// The abandoned operation may still own the old buffer.
				this.buffer=new ArrayBuffer(0);
				this.stats.readRetries=(this.stats.readRetries??0)+1;
				this.progress?.("重试停顿的原文读取");
				if(++this.stalls>=2) {
					this.fallback=true;
					this.stats.readFallbacks=(this.stats.readFallbacks??0)+1;
				}
			} finally {if(sparse) this.close();}
		}
		const part=this.source.slice(start,end);
		const bytes=await timedIO(part.arrayBuffer(),this.timeout*5,signal);
		if(bytes.byteLength!==end-start) throw Error("源文件读取不完整");
		return new Uint8Array(bytes);
	}
}
