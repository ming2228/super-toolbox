import {apiUrl} from "../http/apiBase.ts";
import http from "../http/defaultInstance.ts";
import {isLocalRunnerService} from "../http/serviceContext.ts";
import type {PageIndex} from "./jsonPages.ts";

export type TextJob =
	| {op:"format"; text:string; space:number}
	| {op:"validate"; text:string}
	| {op:"search"; text:string; query:string};
type TextResult = {text?:string; offset?:number};

// The desktop proxy is loopback even for a remote account. Check the selected
// service before sending any data, and never follow a redirect with the body.
const localRequest = {adapter:"fetch", fetchOptions:{redirect:"error"}} as const;

export async function scan(blob: Blob, signal: AbortSignal, update: (done: number) => void): Promise<PageIndex> {
	signal.throwIfAborted();
	if (isLocalRunnerService()) {
		update(0);
		const {success,result} = await http.post<PageIndex>(apiUrl("/jsonEditor/compute/index"), blob, {
			...localRequest, signal, headers:{"Content-Type":"application/octet-stream"}
		});
		signal.throwIfAborted();
		if (success && typeof result?.array === "boolean" && typeof result.object === "boolean" &&
			Array.isArray(result.ranges) && result.ranges.length) {
			update(blob.size);
			return result;
		}
	}
	// A scan is individually cancellable, independent of any editor operations.
	return new Promise<PageIndex>((resolve, reject) => {
		const worker = new Worker(new URL("./jsonPages.worker.ts", import.meta.url), {type:"module"});
		const close = () => {
			worker.terminate();
			signal.removeEventListener("abort", abort);
		};
		const abort = () => { close(); reject(signal.reason); };
		signal.addEventListener("abort", abort, {once:true});
		worker.onmessage = ({data}) => {
			if (data.done !== undefined) return update(data.done);
			close();
			if (data.error) reject(new Error(data.error));
			else resolve(data.index);
		};
		worker.onerror = () => { close(); reject(new Error("无法启动 JSON 解析任务")); };
		worker.postMessage(blob);
	});
}

let textWorker: Worker | undefined;
let nextId = 0;
const pending = new Map<number, {resolve:(result:TextResult)=>void; reject:(error:Error)=>void}>();

function startTextWorker() {
	const worker = new Worker(new URL("./jsonCompute.worker.ts", import.meta.url), {type:"module"});
	worker.onmessage = ({data}) => {
		const request = pending.get(data.id);
		if (!request) return;
		pending.delete(data.id);
		if (data.error) request.reject(new Error(data.error));
		else request.resolve(data.result);
	};
	worker.onerror = worker.onmessageerror = () => {
		worker.terminate();
		textWorker = undefined;
		for (const request of pending.values()) request.reject(new Error("JSON 处理任务失败"));
		pending.clear();
	};
	return worker;
}

async function compute(job: TextJob): Promise<TextResult> {
	if (isLocalRunnerService()) {
		const {success,result} = await http.post<TextResult>(apiUrl("/jsonEditor/compute/text"), job, localRequest);
		if (success && result && typeof result === "object" &&
			(job.op === "validate" || (job.op === "format" ? typeof result.text === "string" : Number.isInteger(result.offset)))) {
			return result;
		}
	}
	return new Promise((resolve, reject) => {
		const worker = textWorker ??= startTextWorker();
		const id = ++nextId;
		worker.postMessage({id,job});
		pending.set(id,{resolve,reject});
	});
}

export async function formatLargeText(text: string, space: number): Promise<string> {
	return (await compute({op:"format",text,space})).text!;
}

export async function validateLargeText(text: string): Promise<void> {
	await compute({op:"validate",text});
}

export async function searchLargeText(text: string, query: string): Promise<number> {
	return (await compute({op:"search",text,query})).offset!;
}
