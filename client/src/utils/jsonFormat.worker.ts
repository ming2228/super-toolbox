export interface JsonFormatWorkerIn {
	raw: string;
	maxChars: number;
}

export interface JsonFormatWorkerOut {
	text: string;
	truncated: boolean;
}

self.onmessage = (e: MessageEvent<JsonFormatWorkerIn>) => {
	const {raw, maxChars} = e.data;
	const trimmed = raw.trim();
	try {
		const data = JSON.parse(trimmed) as unknown;
		if (data === null || typeof data !== "object") {
			const text = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(已截断)` : raw;
			self.postMessage({text, truncated: raw.length > maxChars} satisfies JsonFormatWorkerOut);
			return;
		}
		const pretty = JSON.stringify(data, null, 2);
		if (pretty.length > maxChars) {
			self.postMessage({
				text: `${pretty.slice(0, maxChars)}\n…(已截断预览)`,
				truncated: true
			} satisfies JsonFormatWorkerOut);
			return;
		}
		self.postMessage({text: pretty, truncated: false} satisfies JsonFormatWorkerOut);
	} catch {
		const text = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(已截断)` : raw;
		self.postMessage({text, truncated: raw.length > maxChars} satisfies JsonFormatWorkerOut);
	}
};
