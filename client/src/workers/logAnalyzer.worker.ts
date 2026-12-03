/// <reference lib="webworker" />
import {createLogSearchCache} from "../utils/logSearchCache";
import {LogAnalyzer} from "../utils/logAnalyzer";
import type {LogWorkerRequest, LogWorkerResponse} from "../utils/logAnalyzerWorker";

const worker = self as unknown as DedicatedWorkerGlobalScope;
let analyzer: LogAnalyzer;

worker.onmessage = async ({data}: MessageEvent<LogWorkerRequest>) => {
	if ("files" in data) {
		analyzer = new LogAnalyzer(data.files, createLogSearchCache(data.directory));
		return;
	}
	const {id} = data;
	const respond = (message: LogWorkerResponse) => worker.postMessage(message);
	const progress = (percent: number) => respond({id, progress: percent});
	try {
		let result: unknown;
		switch (data.method) {
			case "previewTotal":
				result = await analyzer.previewTotal(...data.args);
				break;
			case "previewHead":
				result = await analyzer.previewHead(...data.args);
				break;
			case "previewBlock":
				result = await analyzer.previewBlock(...data.args);
				break;
			case "previewSegment":
				result = await analyzer.previewSegment(...data.args);
				break;
			case "search":
				result = await analyzer.search(...data.args, progress);
				break;
			case "searchRows":
				result = await analyzer.searchRows(...data.args);
				break;
			case "locate":
				result = await analyzer.locate(...data.args, progress);
				break;
		}
		respond({id, result});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		const message = error instanceof DOMException && error.name === "NotReadableError"
			? "日志已变动或无法读取，请重新打开文件"
			: detail;
		respond({id, error: message});
	}
};
