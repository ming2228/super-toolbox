import {BlobWindowReader,Stall,timedIO} from "./jsonPipelineReader.ts";

// Blob construction may succeed even if its backing store later fails. Check
// every byte before replacing the source without materializing a second copy.
export async function verifySnapshot(blob:Blob,signal:AbortSignal) {
	signal.throwIfAborted();
	try {
		let size=0;
		const reader=blob.stream().getReader();
		try {
			for(;;) {
				const {done,value}=await timedIO(reader.read(),2000,signal);
				if(done) {
					if(!size || size!==blob.size) throw Error("原文快照不完整");
					return;
				}
				size+=value.byteLength;
				if(!value.byteLength || size>blob.size) throw Error("原文快照不完整");
			}
		} catch(error) {
			void reader.cancel().catch(()=>{});
			signal.throwIfAborted();
			if(!(error instanceof Stall) || !blob.size) throw error;
		} finally {
			reader.releaseLock();
		}
		// Only a stall is recoverable. Resume at the first unverified byte.
		const windows=new BlobWindowReader(blob,{},undefined,"dense");
		try {
			while(size<blob.size) {
				size+=(await windows.read(size,Math.min(size+(512<<10),blob.size),signal)).byteLength;
			}
			signal.throwIfAborted();
		} finally {windows.close();}
	} catch(error) {
		signal.throwIfAborted();
		throw Error("无法保存修改历史，已取消覆盖。请尝试应用到新文档。",{cause:error});
	}
}
