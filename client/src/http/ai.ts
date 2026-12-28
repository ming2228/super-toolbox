import http from "./defaultInstance.ts";

export type ModelId = "hy18" | "hy7" | "ocr";
export type AiModel = {id: ModelId; name: string; source: string; size: number; installed: boolean; offline?: boolean};
export type AiDevice = {id: string; name: string; freeMB?: number; totalMB?: number};
export type AiSettings = {backend: string; device: string; idleSeconds: number; gpuLayers?: number};
export type AiStatus = {
	builtinOcr?: boolean;
	models: AiModel[];
	path: string;
	backends: string[];
	availableBackends: string[];
	settings: AiSettings;
	job?: {id: string; done: number; total: number; message: string; error?: string};
	runtime: {id?: ModelId; device?: string; busy: boolean; message?: string};
};
export type AiOperation =
	| {action: "verify"; id: "ppocr-v6"}
	| {action: "download" | "cancel" | "remove" | "verify" | "load" | "unload"; id: ModelId | "runtime"; backend?: string}
	| ({action: "settings"} & AiSettings);
export type OcrMode = "text" | "table" | "formula" | "chart" | "seal" | "spotting" | "markdown";
type Inference =
	| {action: "translate"; id: Exclude<ModelId, "ocr">; text: string; source: string; target: string; terms: string; context: string}
	| {action: "ocr"; id: "ocr"; image: string; mode: OcrMode};

async function request<T>(data: AiOperation | Inference | {action: "status" | "devices"}) {
	const res = await http.post<T>("/ai", data, {timeout: data.action === "status" ? 15000 : 0});
	if (!res.success || res.result == null) throw new Error(res.message || "AI 服务无响应");
	return res.result;
}

export const aiStatus = () => request<AiStatus>({action: "status"});
export const aiDevices = () => request<AiDevice[]>({action: "devices"});
export const manageAi = (data: AiOperation) => request<boolean>(data);
export const infer = (data: Inference) => request<{text: string; device: string}>(data);
