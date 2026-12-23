/// <reference lib="webworker" />
import {createLogSearchCache} from "../utils/logSearchCache";
import {LogAnalyzer, type LogScanTask, type LogScanResult} from "../utils/logAnalyzer";
import type {LogWorkerRequest, LogWorkerResponse, LogScanRequest, LogScanReply} from "../utils/logAnalyzerWorker";

const worker = self as unknown as DedicatedWorkerGlobalScope;
let analyzer: LogAnalyzer;

function dispatch(task: LogScanTask): Promise<LogScanResult> {
	return new Promise((resolve, reject) => {
		const {port1, port2} = new MessageChannel();
		port1.onmessage = ({data}: MessageEvent<LogScanReply>) => {
			port1.close();
			if ("error" in data) reject(new Error(data.error));
			else resolve(data.result);
		};
		worker.postMessage({task, port: port2} satisfies LogScanRequest, [port2]);
	});
}

worker.onmessage = async ({data}: MessageEvent<LogWorkerRequest>) => {
	if ("files" in data) {
		analyzer = new LogAnalyzer(data.files, createLogSearchCache(data.directory),
			data.width > 1 ? {width: data.width, run: dispatch} : undefined);
		return;
	}
	const {id} = data;
	const respond = (message: LogWorkerResponse) => worker.postMessage(message);
	const progress = (percent: number) => respond({id, progress: percent});
	try {
		let result: unknown;
		switch (data.method) {
			case "scanChunk":
				result = await analyzer.scanChunk(...data.args);
				break;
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
