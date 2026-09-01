import type {HttpOp, HttpRequestSummary} from "../../http/httpClient.ts";

export const OPS_CLIPBOARD_KIND = "http-client-ops";

export const OPS_CLIPBOARD_ERRORS = {
	badClipboard: "剪贴板不是可粘贴的步骤",
	badOp: "步骤格式无效",
	missingRequest: "集合中没有该请求，无法粘贴",
	badCase: "用例不属于该请求，无法粘贴",
	extractInPre: "前置不能粘贴提取变量",
	setHeaderInPost: "后置不能粘贴设置 Headers"
} as const;

const OP_TYPES = new Set<HttpOp["type"]>([
	"wait",
	"if",
	"setVar",
	"setHeader",
	"extract",
	"sendRequest",
	"print",
	"script"
]);

export function encodeOpsClipboard(ops: HttpOp[]): string {
	return JSON.stringify({v: 1, kind: OPS_CLIPBOARD_KIND, ops});
}

export function parseOpsClipboard(text: string): HttpOp[] {
	if (!text || !text.trim()) throw new Error(OPS_CLIPBOARD_ERRORS.badClipboard);
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new Error(OPS_CLIPBOARD_ERRORS.badClipboard);
	}
	if (!raw || typeof raw !== "object") throw new Error(OPS_CLIPBOARD_ERRORS.badClipboard);
	const env = raw as {v?: unknown; kind?: unknown; ops?: unknown};
	if (env.v !== 1 || env.kind !== OPS_CLIPBOARD_KIND || !Array.isArray(env.ops) || env.ops.length === 0) {
		throw new Error(OPS_CLIPBOARD_ERRORS.badClipboard);
	}
	for (const item of env.ops) {
		if (!item || typeof item !== "object" || !OP_TYPES.has((item as HttpOp).type)) {
			throw new Error(OPS_CLIPBOARD_ERRORS.badOp);
		}
	}
	return env.ops as HttpOp[];
}

export function validatePastedOps(
	ops: HttpOp[],
	opts: {phase: "pre" | "post"; requests: HttpRequestSummary[]}
): void {
	for (const op of ops) {
		if (opts.phase === "pre" && op.type === "extract") {
			throw new Error(OPS_CLIPBOARD_ERRORS.extractInPre);
		}
		if (opts.phase === "post" && op.type === "setHeader") {
			throw new Error(OPS_CLIPBOARD_ERRORS.setHeaderInPost);
		}
		if (op.type !== "sendRequest") continue;
		const req = opts.requests.find((r) => r.id === op.requestId);
		if (!op.requestId || !req) throw new Error(OPS_CLIPBOARD_ERRORS.missingRequest);
		if (op.caseId) {
			const ok = (req.cases ?? []).some((c) => c.id === op.caseId);
			if (!ok) throw new Error(OPS_CLIPBOARD_ERRORS.badCase);
		}
	}
}
