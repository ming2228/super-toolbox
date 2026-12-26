import type {HttpNetworkAccess, HttpSendInput, HttpSendResult} from "./httpClientTypes.js";
import {createRun, persistRun, readRun, readPage, readDetail} from "./httpClientLoopResults.js";
import {randomUUID} from "../../storage/native.js";
import type {LoopConfig, LoopConditionExpr, LoopResult, LoopResultsPage, LoopRunSnapshot, LoopValue, LoopResponse} from "../../../../shared/httpClientLoop.js";
import {markJsonVariables, readVariable} from "../../../../shared/httpClientLoopValues.js";
import {saveLoopConfig, validateLoopConfig} from "./httpClientLoopStore.js";
import {compareValue} from "./httpClientOps.js";
import {resolveMergedVars, interpolateTemplates} from "./httpClientVars.js";
import {inputFromSaved, sendHttp} from "../../storage/jobs.js";
import {resolveRequestInherit} from "./httpClientInherit.js";
import {getVaultStatus, requireVaultUnlocked} from "./vaultService.js";

const TEXT_CAP = 256 * 1024;

type Run = {
	snapshot: LoopRunSnapshot;
	config: LoopConfig;
	input: HttpSendInput;
	vars: Record<string, string>;
	tempKeys: Set<string>;
	controller: AbortController;
	done: Promise<void>;
};
const runs = new Map<string, Run>();

function fail(statusCode: number, message: string): never {
	throw Object.assign(new Error(message), {statusCode});
}
function message(err: unknown): string { return err instanceof Error ? err.message : String(err); }
function running(run: Run): boolean { return run.snapshot.state === "running" || run.snapshot.state === "stopping"; }
export function hasRunningLoop(): boolean { return [...runs.values()].some(running); }
function stripTemplate(text: string): string { return text.trim().replace(/^\{\{\s*([\s\S]*?)\s*\}\}$/, "$1"); }

function conditionMatches(expr: LoopConditionExpr, vars: Record<string, string>): boolean {
	if ("items" in expr) return expr.join === "and"
		? expr.items.every((item) => conditionMatches(item, vars))
		: expr.items.some((item) => conditionMatches(item, vars));
	let value: LoopValue | undefined;
	try { value = readVariable(stripTemplate(expr.key), vars); }
	catch (err) { if (expr.op !== "exists" && expr.op !== "notExists") throw err; }
	return compareValue(value, expr.op, interpolateTemplates(expr.value ?? "", vars));
}

function variablesSnapshot(run: Run): Record<string, LoopValue> {
	const values: Record<string, LoopValue> = Object.create(null);
	for (const key of run.tempKeys) {
		if (!Object.hasOwn(run.vars, key)) continue;
		values[key] = structuredClone(readVariable(key, run.vars));
	}
	return values;
}

function boundedResult(row: LoopResult): void {
	let remaining = TEXT_CAP;
	const limit = (value: string): string => {
		const size = Buffer.byteLength(value, "utf8");
		if (size <= remaining) { remaining -= size; return value; }
		const result = Buffer.from(value, "utf8").subarray(0, remaining).toString("utf8");
		remaining = 0;
		row.truncated = true;
		return result + "\n[循环结果已截断]";
	};
	const response = row.response ?? row.partialResponse;
	if (response) {
		if (response.body != null) response.body = limit(response.body);
		if (response.actualRequest) response.actualRequest.body = limit(response.actualRequest.body);
		if (response.logs) response.logs = response.logs.slice(0, 1000).map(limit);
		for (const nested of [...(response.preRequests ?? []), ...(response.postRequests ?? [])]) {
			nested.body = limit(nested.body);
			nested.actualRequest.body = limit(nested.actualRequest.body);
		}
		if (row.truncated) response.truncated = true;
	}
}

function finish(run: Run, state: LoopRunSnapshot["state"], reason: LoopRunSnapshot["stopReason"], error: string | null = null) {
	run.snapshot.state = state;
	run.snapshot.stopReason = reason;
	run.snapshot.error = error;
	run.snapshot.finishedAt = Date.now();
	persistRun(run.snapshot);
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted || ms <= 0) { resolve(); return; }
		const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, {once: true});
	});
}

async function execute(run: Run): Promise<void> {
	try {
		let candidate = 0;
		for (;;) {
			if (run.controller.signal.aborted) { finish(run, "stopped", "manual"); return; }
			if (run.config.execution.mode === "count" && candidate >= run.config.execution.count) {
				finish(run, "finished", "count"); return;
			}
			for (const rule of run.config.indexRules) {
				const array = readVariable(stripTemplate(rule.arrayPath), run.vars);
				if (!Array.isArray(array)) fail(400, `索引 ${rule.name} 的来源 ${rule.arrayPath} 不是数组`);
				if (rule.mode === "random" && array.length === 0) fail(400, `索引 ${rule.name} 的随机来源数组为空`);
				run.vars[rule.name] = String(rule.mode === "increment" ? candidate : Math.floor(Math.random() * array.length));
				markJsonVariables(run.vars, [rule.name]);
			}
			if (run.config.execution.mode === "condition" && conditionMatches(run.config.execution.stopCondition, run.vars)) {
				finish(run, "finished", "condition"); return;
			}
			candidate++;
			const row: LoopResult = {
				iteration: candidate, startedAt: Date.now(), durationMs: 0, state: "running",
				variables: variablesSnapshot(run), postVariables: {}, status: null, assertionStatus: "running",
				error: null, response: null, truncated: false
			};
			let partial: Partial<HttpSendResult> = {};
			let prepared = false;
			let configurationError = false;
			const timeoutMs = Math.max(1, run.input.timeoutMs ?? 30000);
			const timeout = AbortSignal.timeout(timeoutMs);
			try {
				const result = await sendHttp({
					...run.input,
					signal: AbortSignal.any([run.controller.signal, timeout]),
					runtimeVars: run.vars, runtimeTempKeys: run.tempKeys,
					onPrepared: (_actual, _vars) => { row.variables = variablesSnapshot(run); prepared = true; },
					onPartialResult: (data) => { partial = {...partial, ...data}; }
				});
				row.response = result;
				row.status = result.status;
				row.assertionStatus = result.tests.some((test) => !test.passed) ? "failed"
					: result.tests.length ? "passed" : (run.input.assertions?.length ? "not-run" : "none");
				row.state = "finished";
				if (result.status < 200 || result.status >= 300 || row.assertionStatus === "failed") {
					row.state = "error";
					row.error = row.assertionStatus === "failed" ? "断言未通过" : `HTTP ${result.status}`;
				}
			} catch (err) {
				configurationError = !!(err as {variableError?: boolean}).variableError;
				if (!prepared) {
					try { row.variables = variablesSnapshot(run); } catch { /* retain the last readable values */ }
				}
				row.state = run.controller.signal.aborted ? "stopped" : "error";
				row.error = run.controller.signal.aborted ? "已手动终止" : timeout.aborted ? "请求超时" : message(err);
				row.status = partial.status ?? null;
				row.assertionStatus = partial.tests?.some((test) => !test.passed) ? "failed" : "not-run";
				row.partialResponse = structuredClone(partial) as Partial<LoopResponse>;
				// A request has no HTTP response on connection/preprocessor failure.
				if (partial.status != null && partial.actualRequest && partial.body != null) {
					row.response = {status: partial.status, durationMs: partial.durationMs ?? Date.now() - row.startedAt,
						headers: partial.headers ?? {}, body: partial.body, truncated: partial.truncated ?? false,
						actualRequest: partial.actualRequest, tests: partial.tests ?? [], logs: partial.logs ?? [],
						preRequests: partial.preRequests ?? [], postRequests: partial.postRequests ?? []};
				}
			} finally {
				if (row.response) delete row.partialResponse;
				row.durationMs = Date.now() - row.startedAt;
				try { row.postVariables = variablesSnapshot(run); }
				catch (err) { row.state = "error"; row.error = message(err); }
				boundedResult(row);
				const next = {...run.snapshot, resultCount: candidate, completed: candidate,
					succeeded: run.snapshot.succeeded + Number(row.state === "finished"),
					failed: run.snapshot.failed + Number(row.state === "error")};
				persistRun(next, row);
				run.snapshot = next;
			}
			if (run.controller.signal.aborted) { finish(run, "stopped", "manual"); return; }
			if (row.state === "error" && (run.config.execution.onError === "stop" || configurationError)) {
				finish(run, "error", "error", row.error); return;
			}
			if (run.config.execution.mode === "count" && candidate >= run.config.execution.count) {
				finish(run, "finished", "count"); return;
			}
			await wait(run.config.execution.intervalMs, run.controller.signal);
			// Yield even without an interval so stop requests are never starved.
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	} catch (err) {
		finish(run, run.controller.signal.aborted ? "stopped" : "error", run.controller.signal.aborted ? "manual" : "error", message(err));
	}
}

export function startLoop(input: LoopConfig, files?: HttpSendInput["files"], networkAccess?: HttpNetworkAccess): LoopRunSnapshot {
	requireVaultUnlocked();
	const config = validateLoopConfig(input);
	for (const run of runs.values()) {
		if (running(run) && run.config.requestId === config.requestId && run.config.caseId === config.caseId) fail(409, "该请求已有循环在执行");
	}
	const savedInput = inputFromSaved(config.requestId, config.caseId, config.environmentId);
	const params = structuredClone(config.requestParams);
	if (params.bodyMode === "multipart") {
		for (const field of params.formItems) {
			if (field.kind === "file" && field.enabled !== false && field.key && !files?.some((file) => file.formItemId === field.id)) fail(400, `form-data 字段 ${field.key} 未选择文件`);
		}
	}
	const vars = Object.assign(Object.create(null) as Record<string, string>, resolveMergedVars(savedInput.collectionId, config.environmentId));
	const tempKeys = new Set(config.variables.map((variable) => variable.name));
	for (const variable of config.variables) vars[variable.name] = variable.value;
	markJsonVariables(vars, config.variables.filter((variable) => variable.valueType === "json").map((variable) => variable.name));
	for (const variable of config.variables) if (variable.valueType === "text") vars[variable.name] = interpolateTemplates(variable.value, vars);
	for (const rule of config.indexRules) tempKeys.add(rule.name);
	const source = {...savedInput, ...params,
		headers: resolveRequestInherit(config.requestId, config.caseId, params.headers).headers,
		networkAccess,
		files: files?.map((file) => ({...file, bytes: Buffer.from(file.bytes)}))};
	saveLoopConfig(config);
	const run: Run = {
		config, input: source, vars, tempKeys, controller: new AbortController(), done: Promise.resolve(),
		snapshot: {id: randomUUID(), requestId: config.requestId, caseId: config.caseId,
			state: "running", stopReason: null, startedAt: Date.now(), finishedAt: null,
			completed: 0, succeeded: 0, failed: 0, total: config.execution.mode === "count" ? config.execution.count : null,
			error: null, rows: [], resultCount: 0}
	};
	createRun(run.snapshot);
	runs.set(run.snapshot.id, run);
	run.done = Promise.resolve().then(() => execute(run)).finally(() => runs.delete(run.snapshot.id));
	return {...run.snapshot};
}

export function currentLoop(requestId?: string, caseId?: string | null): LoopRunSnapshot | null {
	requireVaultUnlocked();
	const snapshot = readRun(undefined, requestId, caseId);
	return snapshot ? {...(runs.get(snapshot.id)?.snapshot ?? snapshot)} : null;
}

export function getLoopRun(id: string): LoopRunSnapshot {
	requireVaultUnlocked();
	const snapshot = runs.get(id)?.snapshot ?? readRun(id);
	if (!snapshot) fail(404, "循环任务不存在或已清理");
	return {...snapshot};
}

export function stopLoop(id: string): LoopRunSnapshot {
	const run = runs.get(id);
	if (!run) return getLoopRun(id);
	if (running(run)) { run.snapshot.state = "stopping"; run.controller.abort(); }
	if (!getVaultStatus().unlocked) return {...run.snapshot, error: null};
	return {...run.snapshot};
}

export function getLoopResults(id: string, page = 1, pageSize = 20): LoopResultsPage {
	if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100)
		fail(400, "页码必须是正整数，每页可读取 1 至 100 条");
	const {resultCount: total} = getLoopRun(id);
	const offset = (page - 1) * pageSize;
	return {runId: id, page, pageSize, total, rows: offset >= total ? [] : readPage(id, offset, pageSize)};
}

export function getLoopResult(id: string, iteration: number): LoopResult {
	requireVaultUnlocked();
	if (!Number.isSafeInteger(iteration) || iteration < 1) fail(404, "该轮结果不存在");
	const result = readDetail(id, iteration);
	if (!result) fail(404, "该轮结果不存在或已清理");
	return result;
}
export async function stopAllLoops(): Promise<void> {
	for (const run of runs.values()) if (running(run)) { run.controller.abort(); run.snapshot.state = "stopping"; }
	await Promise.all([...runs.values()].map((run) => run.done));
	runs.clear();
}
