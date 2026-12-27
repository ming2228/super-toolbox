import {formatJsonWhitespace, previewJsonWhitespace} from "./jsonWhitespace.ts";

export interface JsonFormatWorkerPreviewIn {
	mode: "preview";
	raw: string;
	maxChars: number;
}

export interface JsonFormatWorkerImportIn {
	mode: "import";
	raw: string;
}

/** Backward compat for callers that omit mode */
export interface JsonFormatWorkerLegacyIn {
	raw: string;
	maxChars: number;
}

export type JsonFormatWorkerIn =
	| JsonFormatWorkerPreviewIn
	| JsonFormatWorkerImportIn
	| JsonFormatWorkerLegacyIn;

export interface JsonFormatWorkerOut {
	text: string;
	truncated: boolean;
}

export interface JsonImportWorkerOut {
	ok: true;
	content: string;
}

export interface JsonImportWorkerErrorOut {
	ok: false;
	error: string;
}

function runPreview(raw: string, maxChars: number): JsonFormatWorkerOut {
	const trimmed = raw.trim();
	try {
		const data = JSON.parse(trimmed) as unknown;
		if (data === null || typeof data !== "object") {
			const text = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(已截断)` : raw;
			return {text, truncated: raw.length > maxChars};
		}
		return previewJsonWhitespace(trimmed, maxChars);
	} catch {
		const text = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(已截断)` : raw;
		return {text, truncated: raw.length > maxChars};
	}
}

function runImport(raw: string): JsonImportWorkerOut | JsonImportWorkerErrorOut {
	try {
		const text = raw.trim();
		JSON.parse(text);
		return {ok: true, content: formatJsonWhitespace(text)};
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		return {ok: false, error};
	}
}

self.onmessage = (e: MessageEvent<JsonFormatWorkerIn>) => {
	const msg = e.data;
	if ("mode" in msg && msg.mode === "import") {
		self.postMessage(runImport(msg.raw));
		return;
	}
	const raw = msg.raw;
	const maxChars = msg.maxChars;
	self.postMessage(runPreview(raw, maxChars) satisfies JsonFormatWorkerOut);
};
