import {scanText,type SearchTask} from "./largeJsonSearch.ts";

self.onmessage=({data}:{data:SearchTask})=>{
	try {
		self.postMessage({result:scanText(data)});
	} catch(error) {
		self.postMessage({error:error instanceof Error ? error.message : "查找失败"});
	}
};
