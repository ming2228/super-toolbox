import type {HttpOp, HttpRequestSummary} from "../../http/httpClient.ts";

export const OPS_CLIPBOARD_KIND = "http-client-ops";

export const OPS_CLIPBOARD_ERRORS = {
	badClipboard: "剪贴板不是可粘贴的步骤",
	badOp: "步骤格式无效",
	missingRequest: "集合中没有该请求，无法粘贴",
	badCase: "用例不属于该请求，无法粘贴",
	extractInPre: "前置不能粘贴提取变量",
	setHeaderInPost: "后置不能粘贴设置 Headers",
	illegalInIfBlock: "判断块内不能粘贴提取变量"
} as const;

export type OpsClipboardSendRef = {
	name: string;
	method: string;
	url: string;
	cases?: Record<string, string>;
};

export type ParsedOpsClipboard = {
	ops: HttpOp[];
	sendRefs: Record<string, OpsClipboardSendRef>;
};

const OP_TYPES = new Set<HttpOp["type"]>([
	"wait",
	"if",
	"ifBlock",
	"setVar",
	"setHeader",
	"extract",
	"sendRequest",
	"print",
	"script"
]);

const IF_BLOCK_CHILD_TYPES = new Set<HttpOp["type"]>([
	"wait",
	"if",
	"ifBlock",
	"setVar",
	"setHeader",
	"sendRequest",
	"print",
	"script"
]);

function walkOps(ops: HttpOp[], visit: (op: HttpOp) => void): void {
	for (const op of ops) {
		visit(op);
		if (op.type === "ifBlock") {
			for (const branch of op.branches ?? []) walkOps(branch.ops ?? [], visit);
		}
	}
}

function sendRefFor(req: HttpRequestSummary): OpsClipboardSendRef {
	const cases: Record<string, string> = {};
	for (const item of req.cases ?? []) cases[item.id] = item.name;
	return {name: req.name, method: req.method, url: req.url, cases};
}

export function encodeOpsClipboard(ops: HttpOp[], requests: HttpRequestSummary[] = []): string {
	const sendRefs: Record<string, OpsClipboardSendRef> = {};
	walkOps(ops, (op) => {
		if (op.type !== "sendRequest" || !op.requestId) return;
		const req = requests.find((r) => r.id === op.requestId);
		if (!req) return;
		sendRefs[op.requestId] = sendRefFor(req);
	});
	return JSON.stringify({v: 2, kind: OPS_CLIPBOARD_KIND, ops, sendRefs});
}

export function parseOpsClipboard(text: string): ParsedOpsClipboard {
	if (!text || !text.trim()) throw new Error(OPS_CLIPBOARD_ERRORS.badClipboard);
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new Error(OPS_CLIPBOARD_ERRORS.badClipboard);
	}
	if (!raw || typeof raw !== "object") throw new Error(OPS_CLIPBOARD_ERRORS.badClipboard);
	const env = raw as {v?: unknown; kind?: unknown; ops?: unknown; sendRefs?: unknown};
	if ((env.v !== 1 && env.v !== 2) || env.kind !== OPS_CLIPBOARD_KIND || !Array.isArray(env.ops) || env.ops.length === 0) {
		throw new Error(OPS_CLIPBOARD_ERRORS.badClipboard);
	}
	for (const item of env.ops) {
		if (!isClipboardOp(item)) {
			throw new Error(OPS_CLIPBOARD_ERRORS.badOp);
		}
	}
	const sendRefs: Record<string, OpsClipboardSendRef> = {};
	if (env.sendRefs && typeof env.sendRefs === "object" && !Array.isArray(env.sendRefs)) {
		for (const [id, ref] of Object.entries(env.sendRefs as Record<string, unknown>)) {
			if (!ref || typeof ref !== "object") continue;
			const row = ref as {name?: unknown; method?: unknown; url?: unknown; cases?: unknown};
			if (typeof row.name !== "string" || typeof row.method !== "string" || typeof row.url !== "string") continue;
			const cases: Record<string, string> = {};
			if (row.cases && typeof row.cases === "object" && !Array.isArray(row.cases)) {
				for (const [caseId, name] of Object.entries(row.cases as Record<string, unknown>)) {
					if (typeof name === "string") cases[caseId] = name;
				}
			}
			sendRefs[id] = {name: row.name, method: row.method, url: row.url, cases};
		}
	}
	return {ops: env.ops as HttpOp[], sendRefs};
}

function isClipboardOp(item: unknown): item is HttpOp {
	if (!item || typeof item !== "object" || !OP_TYPES.has((item as HttpOp).type)) return false;
	const op = item as HttpOp;
	if (op.type !== "ifBlock") return true;
	if (!Array.isArray(op.branches)) return false;
	return op.branches.every((branch) => Array.isArray(branch?.ops) && branch.ops.every(isClipboardOp));
}

function uniqueMatch(
	list: HttpRequestSummary[],
	pred: (r: HttpRequestSummary) => boolean
): HttpRequestSummary | undefined {
	const hits = list.filter(pred);
	return hits.length === 1 ? hits[0] : undefined;
}

function matchRequest(
	list: HttpRequestSummary[],
	requestId: string,
	ref?: OpsClipboardSendRef
): HttpRequestSummary | undefined {
	const byId = list.find((r) => r.id === requestId);
	if (byId) return byId;
	if (!ref) return undefined;
	return (
		uniqueMatch(list, (r) => r.name === ref.name && r.method === ref.method && r.url === ref.url) ??
		uniqueMatch(list, (r) => r.name === ref.name && r.method === ref.method) ??
		uniqueMatch(list, (r) => r.name === ref.name)
	);
}

function remapCaseId(
	op: Extract<HttpOp, {type: "sendRequest"}>,
	req: HttpRequestSummary,
	ref?: OpsClipboardSendRef
): string | null {
	const caseId = op.caseId || "";
	if (!caseId) return null;
	if ((req.cases ?? []).some((c) => c.id === caseId)) return caseId;
	const caseName = ref?.cases?.[caseId];
	if (!caseName) return null;
	const hits = (req.cases ?? []).filter((c) => c.name === caseName);
	return hits.length === 1 ? hits[0].id : null;
}

function unboundLabel(op: Extract<HttpOp, {type: "sendRequest"}>, ref?: OpsClipboardSendRef): string {
	if (ref?.name) return ref.method ? `${ref.method} ${ref.name}` : ref.name;
	return op.requestId || "未命名请求";
}

export function resolvePastedSendRequests(
	ops: HttpOp[],
	sendRefs: Record<string, OpsClipboardSendRef>,
	requests: HttpRequestSummary[],
	preferRequests: HttpRequestSummary[] = []
): {ops: HttpOp[]; unbound: string[]} {
	const unbound: string[] = [];
	const next = remapSendOps(ops, sendRefs, requests, preferRequests, unbound);
	return {ops: next, unbound};
}

function remapSendOps(
	ops: HttpOp[],
	sendRefs: Record<string, OpsClipboardSendRef>,
	requests: HttpRequestSummary[],
	preferRequests: HttpRequestSummary[],
	unbound: string[]
): HttpOp[] {
	return ops.map((op) => {
		if (op.type === "ifBlock") {
			return {
				...op,
				branches: op.branches.map((branch) => ({
					...branch,
					ops: remapSendOps(branch.ops ?? [], sendRefs, requests, preferRequests, unbound)
				}))
			};
		}
		if (op.type !== "sendRequest") return op;
		const ref = sendRefs[op.requestId];
		const matched =
			(op.requestId ? matchRequest(preferRequests, op.requestId, ref) : undefined) ??
			(op.requestId ? matchRequest(requests, op.requestId, ref) : undefined) ??
			(ref ? matchRequest(preferRequests, "", ref) : undefined) ??
			(ref ? matchRequest(requests, "", ref) : undefined);
		if (!matched) {
			unbound.push(unboundLabel(op, ref));
			return {...op, requestId: "", caseId: null};
		}
		return {...op, requestId: matched.id, caseId: remapCaseId(op, matched, ref)};
	});
}

export function validatePastedOps(
	ops: HttpOp[],
	opts: {phase: "pre" | "post"; requests: HttpRequestSummary[]},
	inIfBlock = false
): void {
	for (const op of ops) {
		if (inIfBlock && !IF_BLOCK_CHILD_TYPES.has(op.type)) {
			throw new Error(OPS_CLIPBOARD_ERRORS.illegalInIfBlock);
		}
		if (opts.phase === "pre" && op.type === "extract") {
			throw new Error(OPS_CLIPBOARD_ERRORS.extractInPre);
		}
		if (opts.phase === "post" && op.type === "setHeader") {
			throw new Error(OPS_CLIPBOARD_ERRORS.setHeaderInPost);
		}
		if (op.type === "ifBlock") {
			for (const branch of op.branches ?? []) {
				validatePastedOps(branch.ops ?? [], opts, true);
			}
			continue;
		}
		if (op.type !== "sendRequest") continue;
		if (!op.requestId) continue;
		const req = opts.requests.find((r) => r.id === op.requestId);
		if (!req) continue;
		if (op.caseId) {
			const ok = (req.cases ?? []).some((c) => c.id === op.caseId);
			if (!ok) throw new Error(OPS_CLIPBOARD_ERRORS.badCase);
		}
	}
}
