import {listPreOpChain, type PreOpChainItem} from "./httpClientInherit.js";
import {runAssertions, runOps, type OpsRuntime} from "./httpClientOps.js";
import {MemoryCookieJar} from "./httpClientLoadtestContext.js";
import {
	createKeepAliveDispatcher,
	executeLiteHttp
} from "./httpClientLoadtestHttp.js";
import {
	classifyMainError,
	RunMetrics,
	type LoadtestErrorKind,
	type LoadtestSnapshot
} from "./httpClientLoadtestMetrics.js";
import {alignPreRun, enabledOps} from "./httpClientLoadtestPreRun.js";
import {intendedVuCount, shouldStop, validateStart} from "./httpClientLoadtestSchedule.js";
import {
	getLoadtest,
	insertReport,
	type HttpLoadtest,
	type HttpLoadtestStep
} from "./httpClientLoadtestStore.js";
import type {LoadtestFrequency} from "./httpClientLoadtestTypes.js";
import type {PmResponse, PmSendRequestFn} from "./httpClientScript.js";
import {
	applyAuth,
	buildRequestBody,
	inputFromSaved,
	parseHttpUrl,
	type HttpSendInput
} from "./httpClientSend.js";
import {
	getRequest,
	getRequestCase,
	listEnvironments,
	readCollectionVarRecords,
	readEnvVarRecords
} from "./httpClientStore.js";
import type {HttpBodyMode, HttpFormItem, HttpKvItem} from "./httpClientTypes.js";
import {applyPathParams, splitUrlQuery} from "./httpClientUrlParams.js";
import {mockThenInterpolate} from "./httpClientMockJs.js";
import {resolveEnvVars, resolveMergedVars} from "./httpClientVars.js";

export type {LoadtestSnapshot};

const SAMPLE_BODY_CAP = 2048;
const SPAWN_INTERVAL_MS = 200;

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function isEnabledKv(item: {key: string; enabled?: boolean}): boolean {
	return item.enabled !== false && item.key !== "";
}

function sliceSample(text: string): string {
	return text.length <= SAMPLE_BODY_CAP ? text : text.slice(0, SAMPLE_BODY_CAP);
}

function errText(err: unknown): string {
	if (err instanceof Error) return err.message || String(err);
	return String(err);
}

function isTimeoutErr(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const e = err as {name?: string; code?: string; statusCode?: number; cause?: unknown};
	if (e.name === "AbortError" || e.name === "TimeoutError") return true;
	if (e.code === "ABORT_ERR" || e.code === "UND_ERR_ABORTED") return true;
	if (e.statusCode === 499) return true;
	if (e.cause) return isTimeoutErr(e.cause);
	return false;
}

function networkKind(err: unknown): "connect" | "timeout" {
	return isTimeoutErr(err) ? "timeout" : "connect";
}

function stopAsNull(n: number | null | undefined): number | null {
	if (n == null || n <= 0) return null;
	return n;
}

function environmentName(environmentId: string | null): string | null {
	if (!environmentId) return null;
	return listEnvironments().find((e) => e.id === environmentId)?.name ?? null;
}

function stepCollectionId(step: HttpLoadtestStep): string | null {
	if (step.kind !== "ref" || !step.requestId) return null;
	try {
		return getRequest(step.requestId).collectionId;
	} catch {
		return null;
	}
}

export function resolveStepTimeoutMs(
	step: {kind: string; timeoutMs: number},
	assembledTimeoutMs: number
): number {
	if (step.kind === "ref") return assembledTimeoutMs;
	return step.timeoutMs || assembledTimeoutMs;
}

function collectionKeySet(collectionId: string | null): Set<string> {
	if (!collectionId) return new Set();
	try {
		return new Set(readCollectionVarRecords(collectionId).map((r) => r.key));
	} catch {
		return new Set();
	}
}

function mergeCollectionVarsInto(
	vars: Record<string, string>,
	collectionId: string | null,
	environmentId: string | null
): void {
	if (!collectionId) return;
	const merged = resolveMergedVars(collectionId, environmentId);
	for (const [key, value] of Object.entries(merged)) {
		if (!(key in vars)) vars[key] = value;
	}
}

function seedMissingEnvVars(
	vars: Record<string, string>,
	environmentId: string | null
): void {
	for (const [key, value] of Object.entries(resolveEnvVars(environmentId))) {
		if (!(key in vars)) vars[key] = value;
	}
}

function overlayStepVars(
	vars: Record<string, string>,
	tempKeys: Set<string>,
	stickyColKeys: Set<string>,
	prevColKeys: Set<string>,
	collectionId: string | null,
	environmentId: string | null
): void {
	for (const key of prevColKeys) {
		if (tempKeys.has(key) || stickyColKeys.has(key)) continue;
		delete vars[key];
	}
	prevColKeys.clear();
	seedMissingEnvVars(vars, environmentId);
	if (!collectionId) return;
	const merged = resolveMergedVars(collectionId, environmentId);
	for (const key of collectionKeySet(collectionId)) {
		prevColKeys.add(key);
		if (tempKeys.has(key) || stickyColKeys.has(key)) continue;
		if (Object.prototype.hasOwnProperty.call(merged, key)) {
			vars[key] = merged[key]!;
		}
	}
}

function rememberStickyColWrites(
	before: Record<string, string>,
	vars: Record<string, string>,
	collectionKeys: Set<string>,
	stickyColKeys: Set<string>
): void {
	for (const key of collectionKeys) {
		if (!(key in vars)) continue;
		if (!(key in before) || before[key] !== vars[key]) stickyColKeys.add(key);
	}
}

function isEnabledFileFormItem(item: Pick<HttpFormItem, "kind" | "enabled">): boolean {
	return item.enabled !== false && item.kind === "file";
}

function stepHasFileFormItems(step: HttpLoadtestStep): boolean {
	if ((step.formItems ?? []).some(isEnabledFileFormItem)) return true;
	if (step.kind === "ref" && step.requestId) {
		try {
			const input = inputFromSaved(step.requestId, step.caseId, null);
			return (input.formItems ?? []).some(isEnabledFileFormItem);
		} catch {
			return false;
		}
	}
	return false;
}

function collectBrokenRefs(steps: HttpLoadtestStep[]): {brokenRefs: string[]; blankManualUrls: boolean} {
	const brokenRefs: string[] = [];
	let blankManualUrls = false;
	for (const step of steps) {
		if (step.kind === "manual") {
			if (!step.url.trim()) blankManualUrls = true;
			continue;
		}
		if (!step.requestId) {
			brokenRefs.push("");
			continue;
		}
		try {
			getRequest(step.requestId);
		} catch {
			brokenRefs.push(step.requestId);
		}
		if (step.caseId) {
			try {
				getRequestCase(step.caseId);
			} catch {
				brokenRefs.push(step.caseId);
			}
		}
	}
	return {brokenRefs, blankManualUrls};
}

function inputForStep(step: HttpLoadtestStep, environmentId: string | null): HttpSendInput {
	if (step.kind === "ref" && step.requestId) {
		return inputFromSaved(step.requestId, step.caseId, environmentId);
	}
	return {
		collectionId: stepCollectionId(step) ?? "",
		environmentId,
		method: String(step.method || "GET"),
		url: step.url,
		path: step.path,
		query: step.query,
		headers: step.headers,
		formItems: step.formItems,
		bodyMode: step.bodyMode,
		bodyText: step.bodyText,
		authMode: step.authMode,
		auth: step.auth,
		timeoutMs: step.timeoutMs,
		assertions: step.assertions
	};
}

function assembleLite(
	input: HttpSendInput,
	vars: Record<string, string>,
	runtime: {url: string; headers: Record<string, string>; method: string}
): {method: string; url: string; headers: Headers; body: BodyInit | undefined; timeoutMs: number} {
	let method = (runtime.method || input.method || "GET").toUpperCase();
	let urlStr = mockThenInterpolate(runtime.url, vars);
	const pathRows = (input.path ?? []).map((p) => ({
		...p,
		value: mockThenInterpolate(p.value, vars)
	}));
	const {pathUrl} = splitUrlQuery(urlStr);
	urlStr = applyPathParams(pathUrl, pathRows);
	const target = parseHttpUrl(urlStr);
	target.search = "";
	for (const q of input.query ?? []) {
		if (!isEnabledKv(q)) continue;
		target.searchParams.append(mockThenInterpolate(q.key, vars), mockThenInterpolate(q.value, vars));
	}
	urlStr = target.toString();
	const headers = new Headers();
	for (const [key, value] of Object.entries(runtime.headers)) {
		if (!key) continue;
		headers.set(mockThenInterpolate(key, vars), mockThenInterpolate(value, vars));
	}
	applyAuth(headers, input.authMode, input.auth, vars);
	const body = buildRequestBody(input, vars, headers, method);
	return {method, url: urlStr, headers, body, timeoutMs: input.timeoutMs ?? 30000};
}

function headerMapFromInput(input: HttpSendInput): Record<string, string> {
	const headerMap: Record<string, string> = {};
	for (const h of input.headers ?? []) {
		if (!isEnabledKv(h)) continue;
		headerMap[h.key] = h.value;
	}
	return headerMap;
}

function headersFromUnknown(raw: unknown): HttpKvItem[] {
	if (!raw || typeof raw !== "object") return [];
	if (Array.isArray(raw)) {
		return raw
			.filter((row) => row && typeof row === "object")
			.map((row) => {
				const item = row as {key?: unknown; value?: unknown; enabled?: boolean};
				return {key: String(item.key ?? ""), value: String(item.value ?? ""), enabled: item.enabled};
			});
	}
	return Object.entries(raw as Record<string, unknown>).map(([key, value]) => ({
		key,
		value: String(value ?? ""),
		enabled: true
	}));
}

function wrapLitePm(result: {
	status: number;
	headers: Record<string, string>;
	body: string;
}): PmResponse {
	return {
		code: result.status,
		json: () => JSON.parse(result.body),
		text: () => result.body,
		headers: result.headers
	};
}

type PreparedStep = {
	step: HttpLoadtestStep;
	chain: PreOpChainItem[];
	collectionId: string | null;
	entries: HttpLoadtestStep["preRun"];
};

function prepareSteps(loadtest: HttpLoadtest): PreparedStep[] {
	return loadtest.steps.map((step) => {
		let chain: PreOpChainItem[] = [];
		if (step.kind === "ref" && step.requestId) {
			try {
				chain = listPreOpChain(step.requestId, step.caseId);
			} catch {
				chain = [];
			}
		}
		const aligned = alignPreRun(chain, step.preOps, step.preRun);
		return {
			step,
			chain,
			collectionId: stepCollectionId(step),
			entries: aligned.entries
		};
	});
}

type EngineState = {
	loadtest: HttpLoadtest;
	configSnapshot: HttpLoadtest;
	environmentId: string | null;
	environmentName: string | null;
	durationSeconds: number | null;
	maxRequests: number | null;
	metrics: RunMetrics;
	dispatcher: ReturnType<typeof createKeepAliveDispatcher>;
	cookies: MemoryCookieJar;
	sharedVars: Record<string, string>;
	sharedTempKeys: Set<string>;
	sharedStickyColKeys: Set<string>;
	sharedPrevColKeys: Set<string>;
	prepared: PreparedStep[];
	stopRequested: boolean;
	startMs: number;
	inFlight: number;
	activeVus: number;
	spawned: number;
	completed: number;
};

let current: EngineState | null = null;

export function isRunning(): boolean {
	return current !== null;
}

export function requestStop(): void {
	if (current) current.stopRequested = true;
}

function withRunMeta(
	snap: LoadtestSnapshot,
	state: EngineState,
	running: boolean
): LoadtestSnapshot {
	return {
		...snap,
		running,
		loadtestId: state.loadtest.id,
		name: state.loadtest.name
	};
}

export function getCurrentRun(): LoadtestSnapshot | null {
	if (!current) return null;
	const snap = current.metrics.tick(Date.now(), current.activeVus);
	return withRunMeta(snap, current, true);
}

export async function stopActiveRunFor(loadtestId: string): Promise<void> {
	const state = current;
	if (!state || state.loadtest.id !== loadtestId) return;
	state.stopRequested = true;
	const t0 = Date.now();
	while (current === state && Date.now() - t0 < 15000) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	if (current === state) {
		try {
			persistReport(state, "stopped");
		} catch {
			/* config may already be gone */
		} finally {
			clearCurrent(state);
		}
	}
}

function discardCurrentIfLoadtestGone(): void {
	if (!current) return;
	try {
		getLoadtest(current.loadtest.id);
	} catch {
		clearCurrent(current);
	}
}

function isRamping(state: EngineState, elapsedMs: number): boolean {
	const {rampSeconds, vuTarget} = state.loadtest;
	if (rampSeconds <= 0) return state.spawned < vuTarget && !state.stopRequested;
	return elapsedMs < rampSeconds * 1000 && state.spawned < vuTarget;
}

function stopNow(state: EngineState): boolean {
	const elapsedMs = Date.now() - state.startMs;
	return shouldStop({
		elapsedMs,
		durationSeconds: state.durationSeconds,
		completed: state.completed,
		inFlight: state.inFlight,
		maxRequests: state.maxRequests,
		stopRequested: state.stopRequested,
		activeVus: state.activeVus,
		ramping: isRamping(state, elapsedMs)
	});
}

function tryBeginMain(state: EngineState): boolean {
	if (stopNow(state)) return false;
	state.inFlight++;
	return true;
}

function envKeySet(environmentId: string | null): Set<string> {
	if (!environmentId) return new Set();
	try {
		return new Set(readEnvVarRecords(environmentId).map((r) => r.key));
	} catch {
		return new Set();
	}
}

function makeSendSaved(
	state: EngineState,
	vars: Record<string, string>,
	cookies: MemoryCookieJar
): NonNullable<OpsRuntime["sendSaved"]> {
	return async (requestId, caseId) => {
		let collectionId: string | null = null;
		try {
			collectionId = getRequest(requestId).collectionId;
		} catch {
			collectionId = null;
		}
		mergeCollectionVarsInto(vars, collectionId, state.environmentId);
		const input = inputFromSaved(requestId, caseId, state.environmentId);
		const runtime = {
			url: input.url,
			headers: headerMapFromInput(input),
			method: String(input.method || "GET")
		};
		const assembled = assembleLite(input, vars, runtime);
		const result = await executeLiteHttp({
			url: assembled.url,
			method: assembled.method,
			headers: assembled.headers,
			body: assembled.body,
			timeoutMs: assembled.timeoutMs,
			dispatch: state.dispatcher.dispatch,
			cookies
		});
		return {
			status: result.status,
			headers: result.headers,
			body: result.body,
			durationMs: result.durationMs
		};
	};
}

function makeSendRequest(
	state: EngineState,
	vars: Record<string, string>,
	cookies: MemoryCookieJar,
	collectionId: string,
	sendSaved: NonNullable<OpsRuntime["sendSaved"]>
): PmSendRequestFn {
	return async (arg: unknown) => {
		if (typeof arg === "string") {
			return wrapLitePm(await sendSaved(arg, null));
		}
		if (!arg || typeof arg !== "object") {
			throw httpError(400, "pm.sendRequest 参数无效");
		}
		const obj = arg as Record<string, unknown>;
		if (typeof obj.requestId === "string") {
			return wrapLitePm(
				await sendSaved(obj.requestId, (obj.caseId as string | null) ?? null)
			);
		}
		if (typeof obj.url !== "string") throw httpError(400, "pm.sendRequest 缺少 url");
		const {pathUrl, query} = splitUrlQuery(obj.url);
		const input: HttpSendInput = {
			collectionId,
			environmentId: state.environmentId,
			method: String(obj.method || "GET"),
			url: pathUrl,
			query,
			headers: headersFromUnknown(obj.headers ?? obj.header),
			bodyMode: (typeof obj.bodyMode === "string" ? obj.bodyMode : obj.body ? "raw" : "none") as HttpBodyMode,
			bodyText: obj.body != null ? String(obj.body) : "",
			authMode: "none",
			auth: {},
			timeoutMs: 30000
		};
		const assembled = assembleLite(input, vars, {
			url: input.url,
			headers: headerMapFromInput(input),
			method: String(input.method || "GET")
		});
		const result = await executeLiteHttp({
			url: assembled.url,
			method: assembled.method,
			headers: assembled.headers,
			body: assembled.body,
			timeoutMs: assembled.timeoutMs,
			dispatch: state.dispatcher.dispatch,
			cookies
		});
		return wrapLitePm(result);
	};
}

function makeRuntime(
	state: EngineState,
	prepared: PreparedStep,
	vars: Record<string, string>,
	tempKeys: Set<string>,
	cookies: MemoryCookieJar,
	input: HttpSendInput
): OpsRuntime {
	const sendSaved = makeSendSaved(state, vars, cookies);
	return {
		vars,
		url: input.url,
		headers: headerMapFromInput(input),
		method: String(input.method || "GET"),
		collectionId: prepared.collectionId ?? "",
		environmentId: state.environmentId,
		envKeys: envKeySet(state.environmentId),
		collectionKeys: collectionKeySet(prepared.collectionId),
		tempKeys,
		logs: [],
		tests: [],
		persistVars: false,
		sendSaved,
		sendRequest: makeSendRequest(state, vars, cookies, prepared.collectionId ?? "", sendSaved)
	};
}

async function runFrequencyOps(
	state: EngineState,
	prepared: PreparedStep,
	frequency: LoadtestFrequency,
	vars: Record<string, string>,
	tempKeys: Set<string>,
	stickyColKeys: Set<string>,
	prevColKeys: Set<string>,
	cookies: MemoryCookieJar
): Promise<{failed: boolean; runtime: OpsRuntime}> {
	overlayStepVars(vars, tempKeys, stickyColKeys, prevColKeys, prepared.collectionId, state.environmentId);
	const before = {...vars};
	const input = inputForStep(prepared.step, state.environmentId);
	const runtime = makeRuntime(state, prepared, vars, tempKeys, cookies, input);
	const ops = enabledOps(prepared.chain, prepared.step.preOps, prepared.entries, frequency);
	if (ops.length === 0) return {failed: false, runtime};
	await runOps(ops, runtime);
	rememberStickyColWrites(before, vars, runtime.collectionKeys, stickyColKeys);
	return {failed: runtime.tests.some((t) => !t.passed), runtime};
}

function persistReport(
	state: EngineState,
	status: "finished" | "stopped" | "setup_failed"
): void {
	const snap = state.metrics.tick(Date.now(), state.activeVus);
	insertReport({
		loadtestId: state.loadtest.id,
		status,
		environmentName: state.environmentName,
		configSnapshot: state.configSnapshot,
		summary: {...snap, running: false, completed: state.completed, failed: snap.failed},
		series: snap.series,
		samples: state.metrics.getSamples()
	});
}

function clearCurrent(state: EngineState): void {
	try {
		state.dispatcher.close();
	} catch {
		/* already closed */
	}
	if (current === state) current = null;
}

async function failSetup(
	state: EngineState,
	sample?: {stepId: string; kind: LoadtestErrorKind; message: string}
): Promise<LoadtestSnapshot> {
	if (sample) {
		state.metrics.pushSample(sample.stepId, sample.kind, sliceSample(sample.message));
	}
	try {
		persistReport(state, "setup_failed");
	} finally {
		clearCurrent(state);
	}
	const snap = state.metrics.tick(Date.now(), 0);
	return {...withRunMeta(snap, state, false), completed: 0};
}

function setupAssertionSample(prepared: PreparedStep, runtime: OpsRuntime): {
	stepId: string;
	kind: LoadtestErrorKind;
	message: string;
} {
	const body = runtime.lastResponse?.body ?? "";
	const errMsg = runtime.tests.find((t) => !t.passed)?.error ?? "";
	return {
		stepId: prepared.step.id,
		kind: "assertion",
		message: body || errMsg || "assertion failed"
	};
}

async function runOnceAll(state: EngineState): Promise<LoadtestSnapshot | null> {
	const vars = state.sharedVars;
	const tempKeys = state.sharedTempKeys;
	const stickyColKeys = state.sharedStickyColKeys;
	const prevColKeys = state.sharedPrevColKeys;
	const cookies = state.cookies;
	for (const prepared of state.prepared) {
		try {
			const {failed, runtime} = await runFrequencyOps(
				state,
				prepared,
				"once-all",
				vars,
				tempKeys,
				stickyColKeys,
				prevColKeys,
				cookies
			);
			if (failed) return failSetup(state, setupAssertionSample(prepared, runtime));
		} catch (err) {
			return failSetup(state, {
				stepId: prepared.step.id,
				kind: networkKind(err),
				message: errText(err)
			});
		}
	}
	return null;
}

async function runVu(state: EngineState): Promise<void> {
	state.activeVus++;
	const cookies = state.cookies.clone();
	const vars = {...state.sharedVars};
	const tempKeys = new Set(state.sharedTempKeys);
	const stickyColKeys = new Set(state.sharedStickyColKeys);
	const prevColKeys = new Set(state.sharedPrevColKeys);
	try {
		for (const prepared of state.prepared) {
			try {
				const {failed} = await runFrequencyOps(
					state,
					prepared,
					"once-vu",
					vars,
					tempKeys,
					stickyColKeys,
					prevColKeys,
					cookies
				);
				if (failed) {
					state.metrics.recordPreError();
					return;
				}
			} catch {
				state.metrics.recordPreError();
				return;
			}
		}

		while (!stopNow(state)) {
			const iterStart = Date.now();
			for (const prepared of state.prepared) {
				if (stopNow(state)) break;
				let runtime: OpsRuntime;
				try {
					const ran = await runFrequencyOps(
						state,
						prepared,
						"every-iter",
						vars,
						tempKeys,
						stickyColKeys,
						prevColKeys,
						cookies
					);
					runtime = ran.runtime;
					if (ran.failed) state.metrics.recordPreError();
				} catch {
					state.metrics.recordPreError();
					const input = inputForStep(prepared.step, state.environmentId);
					runtime = makeRuntime(state, prepared, vars, tempKeys, cookies, input);
				}

				if (!tryBeginMain(state)) break;
				const input = inputForStep(prepared.step, state.environmentId);
				const assertions =
					prepared.step.kind === "ref"
						? [...(input.assertions ?? [])]
						: [...(prepared.step.assertions ?? [])];
				let error: LoadtestErrorKind | null = null;
				let status = 0;
				let durationMs = 0;
				let sampleBody = "";
				const mainStart = Date.now();
				try {
					const assembled = assembleLite(input, vars, {
						url: runtime.url,
						headers: runtime.headers,
						method: runtime.method
					});
					const result = await executeLiteHttp({
						url: assembled.url,
						method: assembled.method,
						headers: assembled.headers,
						body: assembled.body,
						timeoutMs: resolveStepTimeoutMs(prepared.step, assembled.timeoutMs),
						dispatch: state.dispatcher.dispatch,
						cookies
					});
					status = result.status;
					durationMs = result.durationMs;
					sampleBody = result.body;
					runtime.lastResponse = {
						status: result.status,
						headers: result.headers,
						body: result.body,
						durationMs: result.durationMs
					};
					const testsBefore = runtime.tests.length;
					await runAssertions(assertions, runtime, runtime.lastResponse);
					const assertionFailed = runtime.tests.slice(testsBefore).some((t) => !t.passed);
					error = classifyMainError({status, assertionFailed});
				} catch (err) {
					durationMs = Date.now() - mainStart;
					const network = networkKind(err);
					error = classifyMainError({network});
					sampleBody = errText(err);
				} finally {
					state.inFlight--;
				}
				if (error) state.metrics.pushSample(prepared.step.id, error, sliceSample(sampleBody));
				state.metrics.recordMain(prepared.step.id, durationMs, error, status);
				state.completed++;
			}
			state.metrics.recordIteration(Date.now() - iterStart);
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	} finally {
		state.activeVus--;
	}
}

async function runBackground(state: EngineState): Promise<void> {
	const vuPromises: Promise<void>[] = [];
	try {
		while (current === state) {
			const elapsedMs = Date.now() - state.startMs;
			const intended = intendedVuCount({
				elapsedMs,
				rampSeconds: state.loadtest.rampSeconds,
				vuTarget: state.loadtest.vuTarget
			});
			while (state.spawned < intended && !state.stopRequested) {
				state.spawned++;
				vuPromises.push(runVu(state));
			}
			if (stopNow(state)) break;
			await new Promise<void>((resolve) => setTimeout(resolve, SPAWN_INTERVAL_MS));
		}
		await Promise.all(vuPromises);
	} finally {
		if (current === state) {
			const status = state.stopRequested ? "stopped" : "finished";
			try {
				persistReport(state, status);
			} finally {
				clearCurrent(state);
			}
		}
	}
}

export async function startLoadtest(opts: {
	loadtestId: string;
	environmentId: string | null;
}): Promise<LoadtestSnapshot> {
	discardCurrentIfLoadtestGone();
	const loadtest = getLoadtest(opts.loadtestId);
	const {brokenRefs, blankManualUrls} = collectBrokenRefs(loadtest.steps);
	const durationSeconds = stopAsNull(loadtest.durationSeconds);
	const maxRequests = stopAsNull(loadtest.maxRequests);
	const check = validateStart({
		stepCount: loadtest.steps.length,
		durationSeconds,
		maxRequests,
		vuTarget: loadtest.vuTarget,
		brokenRefs,
		blankManualUrls,
		alreadyRunning: current !== null,
		hasFileFormItems: loadtest.steps.some(stepHasFileFormItems)
	});
	if (!check.ok) throw httpError(check.statusCode, check.message);

	const configSnapshot = getLoadtest(opts.loadtestId);
	const dispatcher = createKeepAliveDispatcher(loadtest.vuTarget);
	const metrics = new RunMetrics(loadtest.steps.map((s) => s.id));
	const state: EngineState = {
		loadtest,
		configSnapshot,
		environmentId: opts.environmentId,
		environmentName: environmentName(opts.environmentId),
		durationSeconds,
		maxRequests,
		metrics,
		dispatcher,
		cookies: MemoryCookieJar.fromEnvironment(opts.environmentId),
		sharedVars: resolveEnvVars(opts.environmentId),
		sharedTempKeys: new Set(),
		sharedStickyColKeys: new Set(),
		sharedPrevColKeys: new Set(),
		prepared: prepareSteps(loadtest),
		stopRequested: false,
		startMs: Date.now(),
		inFlight: 0,
		activeVus: 0,
		spawned: 0,
		completed: 0
	};
	current = state;

	const setupFailed = await runOnceAll(state);
	if (setupFailed) return setupFailed;

	state.startMs = Date.now();
	state.metrics.tick(state.startMs, 0);
	void runBackground(state);
	return getCurrentRun() ?? withRunMeta(state.metrics.tick(Date.now(), 0), state, true);
}
