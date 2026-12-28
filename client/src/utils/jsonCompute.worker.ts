import type {TextJob} from "./jsonCompute.ts";
import {formatJsonWhitespace} from "./jsonWhitespace.ts";

function run(job: TextJob) {
	if (job.op === "search") return {offset:job.text.indexOf(job.query)};
	// Parse only for syntax. Formatting the original tokens preserves long IDs,
	// duplicate keys and escapes, with a bounded output for deep nesting.
	JSON.parse(job.text);
	return job.op === "format" ? {text:formatJsonWhitespace(job.text,job.space)} : {};
}

self.onmessage = ({data:{id,job}}: MessageEvent<{id:number; job:TextJob}>) => {
	try {
		self.postMessage({id,result:run(job)});
	} catch (error) {
		self.postMessage({id,error:error instanceof Error ? error.message : "JSON 解析失败"});
	}
};
