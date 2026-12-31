import {scanText,type SearchTask,type SearchResult} from "./largeJsonSearch.ts";

// Regexps are supplied by users. Bound each execution outside the UI thread,
// even when called just to decorate a newly mounted editor.
let worker:Worker|undefined;
let tail=Promise.resolve();
function run(task:SearchTask) {
	return new Promise<SearchResult>((resolve,reject)=>{
		const instance=worker??=new Worker(new URL("./largeJsonSearch.worker.ts",import.meta.url),{type:"module"});
		const fail=()=>{
			clearTimeout(timer);
			instance.terminate();
			worker=undefined;
			reject(Error("正则表达式超时或执行失败，请简化表达式"));
		};
		const timer=setTimeout(fail,2000);
		instance.onerror=instance.onmessageerror=fail;
		instance.onmessage=({data})=>{
			clearTimeout(timer);
			if(data.error) reject(Error(data.error));
			else resolve(data.result);
		};
		instance.postMessage(task);
	});
}

export async function scan(task:SearchTask) {
	if(!task.options.regexp || typeof Worker==="undefined") return scanText(task);
	const result=tail.then(()=>run(task));
	tail=result.then(()=>{},()=>{});
	return result;
}
