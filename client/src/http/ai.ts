import http from "./defaultInstance.ts";

export type ModelId = "hy18" | "hy7" | "ocr";
export type AiModel = {id: ModelId; name: string; source: string; size: number; installed: boolean; offline?: boolean};
export type AiDevice = {id: string; name: string; freeMB?: number; totalMB?: number};
export type AiSettings = {backend: string; device: string; idleSeconds: number; gpuLayers?: number};
export type DownloadId = ModelId | "runtime";
export type AiJob = {
	id: DownloadId; done: number; total: number; message: string; error?: string; file?: string; backend?: string;
};
type AiRuntime = {id: ModelId; device?: string; busy: boolean; message?: string; queued?: number; batch?: boolean};
export type AiStatus = {
	builtinOcr?: boolean;
	models: AiModel[];
	path: string;
	backends: string[];
	availableBackends: string[];
	settings: AiSettings;
	jobs: AiJob[];
	runtimes: AiRuntime[];
};
export type AiOperation =
	| {action: "verify"; id: "ppocr-v6"}
	| {action: "remove" | "verify" | "unload"; id: ModelId}
	| {action: "load"; id: ModelId; requestId?: string}
	| {action: "download"; id: DownloadId; backend?: string}
	| {action: "cancel"; scope: "download"; id: DownloadId}
	| {action: "cancel"; scope: "inference"; id: ModelId; requestId?: string}
	| {action: "beginBatch" | "endBatch"; id: "ocr"; batchId: string}
	| ({action: "settings"} & AiSettings);
export type OcrMode = "text" | "table" | "formula" | "chart" | "seal" | "spotting" | "markdown";
type Inference = {requestId: string} & (
	| {action: "translate"; id: Exclude<ModelId, "ocr">; text: string; source: string; target: string; terms: string; context: string}
	| {action: "ocr"; id: "ocr"; batchId?: string; image: string | Blob; mode: OcrMode}
);

async function request<T>(data: AiOperation | Inference | {action: "status" | "devices"}, signal?: AbortSignal) {
	const res = await http.post<T>("/ai", data, {signal, timeout: data.action === "status" ? 15000 : 0});
	if (!res.success || res.result == null) throw new Error(res.message || "AI 服务无响应");
	return res.result;
}

let binaryOcr = false;
export async function aiStatus(): Promise<AiStatus> {
	const status = await request<AiStatus & {binaryOcr?:boolean; job?: AiJob; runtime?: AiRuntime}>({action: "status"});
	binaryOcr = status.binaryOcr === true;
	return {
		...status,
		jobs: status.jobs ?? (status.job ? [status.job] : []),
		runtimes: status.runtimes ?? (status.runtime?.id ? [status.runtime] : []),
	};
}
export const aiDevices = () => request<AiDevice[]>({action: "devices"});
export const manageAi = (data: AiOperation, signal?: AbortSignal) => request<boolean>(data, signal);
type InferenceResult = {text: string; device: string};
export async function infer(data: Inference, signal: AbortSignal) {
	if (data.action !== "ocr" || typeof data.image === "string") return request<InferenceResult>(data, signal);
	const {image, ...metadata} = data;
	if (!binaryOcr) {
		const url = await new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(String(reader.result));
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(image);
		});
		return request<InferenceResult>({...metadata, image:url}, signal);
	}
	const body = new Blob([JSON.stringify(metadata), "\n", image], {type:"application/octet-stream"});
	const res = await http.post<InferenceResult>("/ai", body, {signal, timeout:0, headers:{"Content-Type":body.type}});
	if (!res.success || res.result == null) throw new Error(res.message || "AI 服务无响应");
	return res.result;
}
