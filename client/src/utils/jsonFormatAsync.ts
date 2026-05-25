import type {JsonFormatWorkerIn, JsonFormatWorkerOut} from "./jsonFormat.worker.ts";

const PREVIEW_MAX_CHARS = 80_000;
/** 超过此长度不在页面内美化，仅提供新标签页查看 */
/** 页面内 Worker 美化上限；更大内容只提供新标签页 */
export const JSON_PREVIEW_INLINE_LIMIT = 96_000;

/** 只检查首个非空白字符，避免对大字符串 trim */
export function looksLikeJsonStructure(raw: string): boolean {
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i];
		if (c === " " || c === "\n" || c === "\r" || c === "\t") continue;
		return c === "{" || c === "[";
	}
	return false;
}

export function openTextInNewTab(text: string) {
	const blob = new Blob([text], {type: "application/json;charset=utf-8"});
	const url = URL.createObjectURL(blob);
	const tab = window.open(url, "_blank", "noopener,noreferrer");
	if (!tab) {
		URL.revokeObjectURL(url);
		throw new Error("请允许弹出窗口，或改用复制");
	}
	tab.addEventListener("load", () => URL.revokeObjectURL(url), {once: true});
}

export function formatJsonPreviewAsync(
	raw: string,
	maxChars = PREVIEW_MAX_CHARS
): Promise<JsonFormatWorkerOut> {
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL("./jsonFormat.worker.ts", import.meta.url), {type: "module"});
		const done = (result: JsonFormatWorkerOut) => {
			worker.terminate();
			resolve(result);
		};
		const fail = () => {
			worker.terminate();
			reject(new Error("JSON 格式化失败"));
		};
		worker.onmessage = (e: MessageEvent<JsonFormatWorkerOut>) => done(e.data);
		worker.onerror = fail;
		worker.postMessage({raw, maxChars} satisfies JsonFormatWorkerIn);
	});
}
