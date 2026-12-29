import {Decimal, decimal, parseExact, stringifyExact} from "../../../../shared/precision.js";
import type {PmSendRequestFn, ScriptResult} from "./httpClientTypes.js";
import {runHttpScript} from "../../storage/jobs.js";
import type {ScriptBody, ScriptHeader} from "./httpClientScriptRequest.js";
import {copyVariableTypes} from "../../../../shared/httpClientLoopValues.js";
import {interpolateTemplates} from "./httpClientVars.js";
import {hasJsonVariables, readVariable, writeVariable} from "../../../../shared/httpClientLoopValues.js";
import type {LoopValue} from "../../../../shared/httpClientLoop.js";
import {getRequest, putCollectionVar, putEnvVar} from "./httpClientStore.js";
import type {
	HttpAssertion,
	HttpCompareOp,
	HttpCondition,
	HttpConditionExpr,
	HttpExtract,
	HttpIfThen,
	HttpOp,
	HttpPrint,
	HttpSendRequestChild
} from "./httpClientTypes.js";
import {
	conditionFromIf,
	IF_BLOCK_CHILD_TYPES,
	isConditionGroup,
	MAX_IF_BLOCK_DEPTH
} from "./httpClientCondition.js";

export const MAX_WAIT_MS = 30000;

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

export function evalJsonPath(data: unknown, path: string): unknown {
	const p = path.trim();
	if (p === "$") return data;
	if (!p.startsWith("$")) throw httpError(400, `无效的 JSONPath ${path}`);
	const rest = p.slice(1);
	const re = /\.([A-Za-z_][\w]*)|\[(\d+)\]/g;
	let last = 0;
	let cur: unknown = data;
	let m: RegExpExecArray | null;
	while ((m = re.exec(rest))) {
		if (m.index !== last) throw httpError(400, `无效的 JSONPath ${path}`);
		last = m.index + m[0].length;
		if (m[1]) {
			if (!cur || typeof cur !== "object" || Array.isArray(cur) || cur instanceof Decimal) return undefined;
			cur = (cur as Record<string, unknown>)[m[1]];
		} else {
			if (!Array.isArray(cur)) return undefined;
			cur = cur[Number(m[2])];
		}
	}
	if (last !== rest.length) throw httpError(400, `无效的 JSONPath ${path}`);
	return cur;
}

export type HttpResponseSnap = {
	status: number;
	headers: Record<string, string>;
	body: string;
	durationMs: number;
};

export type OpsRuntime = {
	body?: ScriptBody;
	resolveBody?: (vars: Record<string, string>) => ScriptBody;
	headerItems?: ScriptHeader[];
	vars: Record<string, string>;
	url: string;
	headers: Record<string, string>;
	method: string;
	collectionId: string;
	environmentId: string | null;
	envKeys: Set<string>;
	collectionKeys: Set<string>;
	tempKeys: Set<string>;
	logs: string[];
	tests: ScriptResult["tests"];
	sendRequest?: PmSendRequestFn;
	sendSaved?: (requestId: string, caseId?: string | null) => Promise<HttpResponseSnap>;
	signal?: AbortSignal;
	lastResponse?: HttpResponseSnap;
	stopAll?: boolean;
	phase?: "pre" | "post";
	/** When false, env/collection setVar updates runtime only (no store writes). Default: persist. */
	persistVars?: boolean;
	/** Loadtest pre has no main-request failure: leftover then=fail acts as skipRest. */
	preIfThenFail?: "throw" | "skipRest";
	allowTempSet?: boolean;
	allowCollectionSet?: boolean;
	envWrites?: Record<string, string>;
	collectionWrites?: Record<string, string>;
};

function stringifyExtract(value: unknown): string {
	if (value == null) return "";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return stringifyExact(value)!;
}

const VALUELESS_OPS: ReadonlySet<HttpCompareOp> = new Set(["exists", "notExists", "empty", "notEmpty"]);

function isEmptyValue(got: unknown): boolean {
	if (got === undefined || got === null) return true;
	if (typeof got === "string") return got.trim() === "";
	if (Array.isArray(got)) return got.length === 0;
	if (got instanceof Decimal) return false;
	if (typeof got === "object") return Object.keys(got as object).length === 0;
	return false;
}

export function compareValue(got: unknown, op: HttpCompareOp, expected: string): boolean {
	if (op === "exists") return got !== undefined;
	if (op === "notExists") return got === undefined;
	if (op === "empty") return isEmptyValue(got);
	if (op === "notEmpty") return !isEmptyValue(got);
	const left = stringifyExtract(got);
	if (op === "eq") return left === expected;
	if (op === "neq") return left !== expected;
	if (op === "contains") return left.includes(expected);
	if (op === "notContains") return !left.includes(expected);
	try {
		const ln = decimal(left.trim() || "0");
		const rn = decimal(expected.trim() || "0");
		if (!ln.isFinite() || !rn.isFinite()) return false;
		if (op === "gt") return ln.gt(rn);
		if (op === "gte") return ln.gte(rn);
		if (op === "lt") return ln.lt(rn);
		if (op === "lte") return ln.lte(rn);
	} catch {
		return false;
	}
	return false;
}

function lookupHeader(headers: Record<string, string>, name: string): string | undefined {
	const want = name.toLowerCase();
	const found = Object.entries(headers).find(([k]) => k.toLowerCase() === want);
	return found ? found[1] : undefined;
}

function applyRuntimeHeader(runtime: OpsRuntime, key: string, value: string): void {
	const name = key.trim();
	if (!name) throw httpError(400, "请求头名称不能为空");
	const want = name.toLowerCase();
	for (const existing of Object.keys(runtime.headers)) {
		if (existing.toLowerCase() === want) delete runtime.headers[existing];
	}
	runtime.headers[name] = value;
}

function interpolateLoose(input: string, vars: Record<string, string>): string {
	return input.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, rawName: string) => {
		const name = String(rawName).trim();
		return name in vars ? vars[name] : match;
	});
}

function conditionUrl(runtime: OpsRuntime): string {
	return interpolateLoose(runtime.url, runtime.vars).split("?")[0];
}

export function evalCondition(cond: HttpCondition, runtime: OpsRuntime, response?: HttpResponseSnap): boolean {
	const snap = runtime.lastResponse ?? response;
	const needsResponse =
		cond.source === "jsonpath" || cond.source === "status" || cond.source === "body" || cond.source === "time";
	if (needsResponse && !snap) throw httpError(400, "没有可判断的响应");
	let got: unknown;
	if (cond.source === "url") {
		got = conditionUrl(runtime);
	} else if (cond.source === "var") {
		const k = (cond.key ?? "").trim();
		if (hasJsonVariables(runtime.vars) && k) {
			try { got = readVariable(k, runtime.vars); }
			catch (err) { if (cond.op !== "exists" && cond.op !== "notExists") throw err; }
		} else got = k && k in runtime.vars ? runtime.vars[k] : undefined;
	} else if (cond.source === "header") {
		const headers = response ? (runtime.lastResponse ?? response).headers : runtime.headers;
		got = lookupHeader(headers, cond.key ?? "");
	} else if (cond.source === "status") {
		got = snap!.status;
	} else if (cond.source === "time") {
		got = snap!.durationMs;
	} else if (cond.source === "body") {
		got = snap!.body;
	} else {
		got = jsonpathValue(snap!.body, cond.key ?? "$");
	}
	const expected = VALUELESS_OPS.has(cond.op) ? "" : interpolateTemplates(cond.value ?? "", runtime.vars);
	return compareValue(got, cond.op, expected);
}

export function evalConditionExpr(
	expr: HttpConditionExpr,
	runtime: OpsRuntime,
	response?: HttpResponseSnap
): boolean {
	if (isConditionGroup(expr)) {
		if (expr.join === "and") {
			if (expr.items.length === 0) return true;
			return expr.items.every((item) => evalConditionExpr(item, runtime, response));
		}
		if (expr.items.length === 0) return false;
		return expr.items.some((item) => evalConditionExpr(item, runtime, response));
	}
	return evalCondition(expr, runtime, response);
}

function assertionToCondition(item: Exclude<HttpAssertion, {type: "script"}>): HttpCondition {
	if (item.type === "status") return {source: "status", op: item.op, value: String(item.value)};
	if (item.type === "time") return {source: "time", op: item.op, value: String(item.ms)};
	if (item.type === "jsonpath") return {source: "jsonpath", key: item.path, op: item.op, value: item.value};
	if (item.type === "header") return {source: "header", key: item.name, op: item.op, value: item.value};
	if (item.type === "bodyContains") {
		return {source: "body", op: item.op ?? "contains", value: item.value};
	}
	return {source: "var", key: item.key, op: item.op, value: item.value};
}

function assertionName(item: Exclude<HttpAssertion, {type: "script"}>): string {
	if (item.type === "status") return `status ${item.op} ${item.value}`;
	if (item.type === "time") return `time ${item.op} ${item.ms}ms`;
	if (item.type === "jsonpath") return `JSONPath ${item.path} ${item.op}`;
	if (item.type === "header") return `header ${item.name} ${item.op} ${item.value ?? ""}`.trim();
	if (item.type === "bodyContains") return `body ${item.op ?? "contains"} ${item.value ?? ""}`.trim();
	return `var ${item.key} ${item.op}`;
}

function applyScopedVar(
	runtime: OpsRuntime,
	key: string,
	value: string,
	scope: "env" | "collection" | "temp" = "temp",
	typedValue: LoopValue = value
): void {
	const k = key.trim();
	if (!k) throw httpError(400, "变量名不能为空");
	if (scope === "temp" && runtime.allowTempSet === false) {
		throw httpError(400, "全场一次不能设置临时变量");
	}
	if (scope === "collection" && runtime.allowCollectionSet === false) {
		throw httpError(400, "手填步骤不能设置集合变量");
	}
	const assignRuntime = () => {
		if (hasJsonVariables(runtime.vars)) writeVariable(runtime.vars, k, typedValue);
		else runtime.vars[k] = value;
	};
	if (scope === "temp") {
		runtime.tempKeys.add(k);
		assignRuntime();
		return;
	}
	if (scope === "env") {
		if (!runtime.environmentId) throw httpError(400, "未选择环境，无法写入环境变量");
		(runtime.envWrites ??= {})[k] = value;
		if (runtime.persistVars !== false) {
			putEnvVar({environmentId: runtime.environmentId, key: k, value});
		}
		runtime.envKeys.add(k);
		if (!runtime.tempKeys.has(k) && !runtime.collectionKeys.has(k)) assignRuntime();
		return;
	}
	(runtime.collectionWrites ??= {})[k] = value;
	if (runtime.persistVars !== false) {
		putCollectionVar({collectionId: runtime.collectionId, key: k, value});
	}
	runtime.collectionKeys.add(k);
	if (!runtime.tempKeys.has(k)) assignRuntime();
}

function templateValue(text: string, runtime: OpsRuntime): LoopValue {
	const full = /^\{\{\s*([^}]+?)\s*\}\}$/.exec(text.trim());
	return hasJsonVariables(runtime.vars) && full ? readVariable(full[1], runtime.vars) : interpolateTemplates(text, runtime.vars);
}

function applyExtract(extract: HttpExtract, runtime: OpsRuntime, response: HttpResponseSnap): void {
	if (extract.source === "custom") {
		const value = templateValue(extract.value ?? "", runtime);
		applyScopedVar(
			runtime,
			extract.varKey,
			stringifyExtract(value),
			extract.scope ?? "temp",
			value
		);
		return;
	}
	if (hasJsonVariables(runtime.vars) && (extract.scope ?? "temp") === "temp" && extract.source === "body" && extract.expr !== "regex") {
		const value = evalJsonPath(parseExact(response.body), extract.path ?? "$");
		if (value !== undefined) {
			applyScopedVar(runtime, extract.varKey, stringifyExtract(value), "temp", value as LoopValue);
			return;
		}
	}
	applyScopedVar(runtime, extract.varKey, extractValue(extract, response), extract.scope ?? "temp");
}

const PRINT_TEMPLATE_RE = /\{\{\s*([^}]+?)\s*\}\}/g;
const PRINT_BODY_CAP = 4000;

function interpolatePrint(input: string, vars: Record<string, string>): string {
	return input.replace(PRINT_TEMPLATE_RE, (match, rawName: string) => {
		const name = String(rawName).trim();
		return name in vars ? vars[name] : match;
	});
}

function capText(text: string): string {
	if (text.length <= PRINT_BODY_CAP) return text;
	return `${text.slice(0, PRINT_BODY_CAP)}…`;
}

function formatPrint(item: HttpPrint, snap: HttpResponseSnap, runtime: OpsRuntime): string {
	if (item.type === "status") return `status=${snap.status}`;
	if (item.type === "time") return `time=${snap.durationMs}ms`;
	if (item.type === "body") return `body=${capText(snap.body)}`;
	if (item.type === "header") {
		const found = Object.entries(snap.headers).find(
			([k]) => k.toLowerCase() === item.name.toLowerCase()
		);
		return `header ${item.name}=${found?.[1] ?? ""}`;
	}
	if (item.type === "jsonpath") {
		return `${item.path}=${stringifyExtract(jsonpathValue(snap.body, item.path))}`;
	}
	return interpolateTemplates(item.value, runtime.vars);
}

function onIfMatched(runtime: OpsRuntime, then: HttpIfThen): "breakOps" | "stop" {
	const skipPreFail = then === "fail" && runtime.preIfThenFail === "skipRest" && runtime.phase !== "post";
	if (then === "skipRest" || skipPreFail) {
		runtime.logs.push("[判断] 条件成立，跳过后续步骤");
		return "breakOps";
	}
	if (runtime.phase === "post") {
		runtime.tests.push({name: "判断", passed: false, error: "条件成立"});
		runtime.stopAll = true;
		return "stop";
	}
	throw httpError(400, "前置判断不成立");
}

async function runSendRequestOp(
	op: Extract<HttpOp, {type: "sendRequest"}>,
	runtime: OpsRuntime
): Promise<void> {
	if (!runtime.sendSaved) throw httpError(400, "无法发送关联请求");
	const snap = await runtime.sendSaved(op.requestId, op.caseId ?? null);
	let label = op.requestId;
	try {
		const req = getRequest(op.requestId);
		label = req.name;
	} catch {
		// keep id
	}
	runtime.logs.push(`[发送] ${label} status=${snap.status} ${snap.durationMs}ms`);
	runtime.lastResponse = snap;
	const children = resolveSendRequestChildren(op);
	for (const child of children) {
		if (runtime.stopAll) return;
		if (child.kind === "extract") {
			applyExtract(child, runtime, snap);
			continue;
		}
		if (child.kind === "print") {
			runtime.logs.push(`[打印] ${formatPrint(child, snap, runtime)}`);
			continue;
		}
		let matched = false;
		try {
			matched = evalConditionExpr(conditionFromIf({...child, type: "if"}), runtime, snap);
		} catch (e) {
			if (runtime.phase === "post") {
				runtime.tests.push({
					name: "判断",
					passed: false,
					error: e instanceof Error ? e.message : String(e)
				});
				continue;
			}
			throw e;
		}
		if (!matched) continue;
		if (onIfMatched(runtime, child.then) === "breakOps") break;
		return;
	}
	if (!runtime.stopAll) {
		await runAssertions(op.assertions ?? [], runtime, snap);
	}
}

export function resolveSendRequestChildren(
	op: Extract<HttpOp, {type: "sendRequest"}>
): HttpSendRequestChild[] {
	if (Array.isArray(op.ops)) return op.ops;
	const out: HttpSendRequestChild[] = [];
	for (const item of op.extracts ?? []) out.push({kind: "extract", ...item});
	for (const item of op.prints ?? []) out.push({kind: "print", ...item});
	return out;
}

function extractValue(op: HttpExtract, response: HttpResponseSnap): string {
	const expr = op.expr ?? "jsonpath";
	const path = op.path ?? "";
	if (op.source === "header") {
		const name = (op.headerName ?? path).toLowerCase();
		const found = Object.entries(response.headers).find(([k]) => k.toLowerCase() === name);
		const raw = found?.[1] ?? "";
		if (expr === "regex") return regexExtract(raw, path);
		return raw;
	}
	if (expr === "regex") return regexExtract(response.body, path);
	let json: unknown;
	try {
		json = parseExact(response.body);
	} catch {
		throw httpError(400, "响应不是合法 JSON，无法提取");
	}
	return stringifyExtract(evalJsonPath(json, path));
}

function regexExtract(text: string, pattern: string): string {
	let re: RegExp;
	try {
		re = new RegExp(pattern);
	} catch {
		throw httpError(400, `无效的正则 ${pattern}`);
	}
	const m = text.match(re);
	if (!m) return "";
	return m[1] ?? m[0];
}

async function runScriptOp(
	kind: "pre" | "post",
	code: string,
	runtime: OpsRuntime,
	response?: HttpResponseSnap
): Promise<void> {
	const result = await runHttpScript(
		kind,
		code,
		{
			vars: runtime.vars,
			url: runtime.url,
			headers: runtime.headers,
			method: runtime.method,
			body: runtime.body,
			resolveBody: runtime.resolveBody,
			headerItems: runtime.headerItems,
			response: response ? {status: response.status, get body() { return response.body; }} : undefined
		},
		runtime.sendRequest
	);
	Object.assign(runtime.vars, result.vars);
	copyVariableTypes(result.vars, runtime.vars);
	runtime.url = result.url;
	runtime.headers = result.headers;
	runtime.headerItems = result.headerItems;
	if (result.body) runtime.body = result.body;
	runtime.logs.push(...result.logs);
	runtime.tests.push(...result.tests);
}

export async function runOps(
	ops: HttpOp[],
	runtime: OpsRuntime,
	response?: HttpResponseSnap,
	depth = 0
): Promise<void> {
	runtime.phase = response ? "post" : "pre";
	for (const op of ops) {
		if (runtime.stopAll) return;
		if (runtime.signal?.aborted) throw httpError(499, "请求已终止");
		if (op.type !== "if" && op.when) {
			let matched = false;
			try {
				matched = evalConditionExpr(op.when, runtime, response);
			} catch (e) {
				if (response) {
					runtime.tests.push({
						name: "步骤条件",
						passed: false,
						error: e instanceof Error ? e.message : String(e)
					});
					continue;
				}
				throw e;
			}
			if (!matched) {
				runtime.logs.push("[判断] 条件不成立，跳过本步骤");
				continue;
			}
		}
		if (op.type === "wait") {
			const ms = Math.min(MAX_WAIT_MS, Math.max(0, Math.floor(op.ms)));
			if (ms > 0) {
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(resolve, ms);
					const onAbort = () => {
						clearTimeout(timer);
						reject(httpError(499, "请求已终止"));
					};
					if (runtime.signal?.aborted) {
						onAbort();
						return;
					}
					runtime.signal?.addEventListener("abort", onAbort, {once: true});
				});
			}
			continue;
		}
		if (op.type === "setVar") {
			const value = templateValue(op.value, runtime);
			applyScopedVar(runtime, op.key, stringifyExtract(value), op.scope, value);
			continue;
		}
		if (op.type === "setHeader") {
			applyRuntimeHeader(
				runtime,
				interpolateTemplates(op.key, runtime.vars),
				interpolateTemplates(op.value, runtime.vars)
			);
			continue;
		}
		if (op.type === "extract") {
			if (!response) throw httpError(400, "前置步骤不能提取响应");
			applyExtract(op, runtime, response);
			continue;
		}
		if (op.type === "sendRequest") {
			await runSendRequestOp(op, runtime);
			continue;
		}
		if (op.type === "print") {
			runtime.logs.push(`[调试] ${interpolatePrint(op.message, runtime.vars)}`);
			continue;
		}
		if (op.type === "ifBlock") {
			await runIfBlockOp(op, runtime, response, depth + 1);
			if (runtime.stopAll) return;
			continue;
		}
		if (op.type === "if") {
			let matched = false;
			try {
				matched = evalConditionExpr(conditionFromIf(op), runtime, response);
			} catch (e) {
				if (response) {
					runtime.tests.push({
						name: "判断",
						passed: false,
						error: e instanceof Error ? e.message : String(e)
					});
					continue;
				}
				throw e;
			}
			if (!matched) continue;
			if (onIfMatched(runtime, op.then) === "breakOps") break;
			return;
		}
		await runScriptOp(response ? "post" : "pre", op.code, runtime, response);
	}
}

function validateIfBlockChildren(op: Extract<HttpOp, {type: "ifBlock"}>, phase: "pre" | "post"): void {
	if (!op.branches?.length || op.branches[0]?.kind !== "if") {
		throw httpError(400, "判断块必须以如果分支开头");
	}
	let seenElse = false;
	for (const branch of op.branches) {
		if (seenElse) throw httpError(400, "判断块否则必须在最后");
		if (branch.kind === "else") seenElse = true;
		else if (branch.kind !== "if" && branch.kind !== "elseIf") {
			throw httpError(400, "判断块分支无效");
		}
		for (const child of branch.ops) {
			if (!IF_BLOCK_CHILD_TYPES.has(child.type)) {
				throw httpError(400, "判断块内不能包含提取变量");
			}
			if (phase === "post" && child.type === "setHeader") {
				throw httpError(400, "判断块后置不能设置 Headers");
			}
			if (child.type === "ifBlock") validateIfBlockChildren(child, phase);
		}
	}
}

async function runIfBlockOp(
	op: Extract<HttpOp, {type: "ifBlock"}>,
	runtime: OpsRuntime,
	response: HttpResponseSnap | undefined,
	depth: number
): Promise<void> {
	if (depth > MAX_IF_BLOCK_DEPTH) throw httpError(400, "判断块嵌套过深");
	const phase: "pre" | "post" = response ? "post" : "pre";
	validateIfBlockChildren(op, phase);
	for (const branch of op.branches) {
		if (runtime.stopAll) return;
		if (branch.kind !== "else") {
			let matched = false;
			try {
				matched = evalConditionExpr(branch.cond, runtime, response);
			} catch (e) {
				if (response) {
					runtime.tests.push({
						name: "判断块",
						passed: false,
						error: e instanceof Error ? e.message : String(e)
					});
					continue;
				}
				throw e;
			}
			if (!matched) continue;
		}
		await runOps(branch.ops, runtime, response, depth);
		return;
	}
}

function jsonpathValue(body: string, path: string): unknown {
	try {
		return evalJsonPath(parseExact(body), path);
	} catch {
		return undefined;
	}
}

export async function runAssertions(
	assertions: HttpAssertion[],
	runtime: OpsRuntime,
	response: HttpResponseSnap
): Promise<void> {
	for (const item of assertions) {
		if (item.type === "script") {
			try {
				await runScriptOp("post", item.code, runtime, response);
			} catch (e) {
				runtime.tests.push({
					name: "断言脚本",
					passed: false,
					error: e instanceof Error ? e.message : String(e)
				});
			}
			continue;
		}
		const name = assertionName(item);
		let passed = false;
		let error: string | undefined;
		try {
			passed = evalCondition(assertionToCondition(item), runtime, response);
			if (!passed) error = "未通过";
		} catch (e) {
			passed = false;
			error = e instanceof Error ? e.message : String(e);
		}
		runtime.tests.push(passed ? {name, passed} : {name, passed, error});
	}
}

export function resolveOps(ops: HttpOp[] | undefined, script: string | undefined): HttpOp[] {
	if (ops && ops.length) return ops;
	if (script && script.trim()) return [{type: "script", code: script}];
	return [];
}
