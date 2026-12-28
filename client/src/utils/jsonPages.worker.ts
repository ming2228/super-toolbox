import {indexJson} from "./jsonPages.ts";

self.onmessage = async (event: MessageEvent<Blob>) => {
	try {
		const index = await indexJson(event.data, done => self.postMessage({done}));
		self.postMessage({index});
	} catch (error) {
		self.postMessage({error: error instanceof Error ? error.message : "JSON 解析失败"});
	}
};
