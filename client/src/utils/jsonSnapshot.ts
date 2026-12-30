// Blob construction may succeed even if its backing store later fails. Check
// every byte before replacing the source without materializing a second copy.
export async function verifySnapshot(blob:Blob,signal:AbortSignal) {
	signal.throwIfAborted();
	try {
		let size=0;
		const reader=blob.stream().getReader();
		try {
			for(;;) {
				signal.throwIfAborted();
				const {done,value}=await reader.read();
				if(done) break;
				size+=value.byteLength;
			}
		} finally {
			reader.releaseLock();
		}
		if(!size || size!==blob.size) throw Error("原文快照不完整");
	} catch(error) {
		signal.throwIfAborted();
		throw Error("无法保存修改历史，已取消覆盖。请尝试应用到新文档。",{cause:error});
	}
}
