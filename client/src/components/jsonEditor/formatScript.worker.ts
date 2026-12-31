import {formatRanges,formatScript} from "./formatScript.ts";

self.onmessage=async ({data})=>{
	try {
		const {lang,code,ranges}=data;
		const edits=ranges.length?await formatRanges(lang,code,ranges):
			[{from:0,to:code.length,insert:(await formatScript(lang,code)).trimEnd()}];
		self.postMessage({edits});
	} catch(error) { self.postMessage({error:String(error)}); }
};
