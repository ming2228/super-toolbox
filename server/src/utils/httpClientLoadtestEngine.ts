import {listPostOpChain, listPreOpChain, type PreOpChainItem} from "./httpClientInherit.js";
import {
	runAssertions,
	runOps,
	type HttpResponseSnap,
	type OpsRuntime
} from "./httpClientOps.js";
import {MemoryCookieJar} from "./httpClientLoadtestContext.js";
import type {HttpNetworkAccess} from "./httpClientNetworkAccess.js";
import {
	createKeepAliveDispatcher,
	executeLiteHttp
} from "./httpClientLoadtestHttp.js";
import {
	commitScopedWrites,
	materializeVars,
	seedLoadtestPools,
	type LoadtestPools
} from "./httpClientLoadtestPools.js";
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
	listEnvironments
} from "./httpClientStore.js";
import type {HttpBodyMode, HttpFormItem, HttpKvItem, HttpOp} from "./httpClientTypes.js";
import {applyPathParams, splitUrlQuery} from "./httpClientUrlParams.js";
import {mockThenInterpolate} from "./httpClientMockJs.js";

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

function mergeCollectionVarsInto(
	state: EngineState,
	vars: Record<string, string>,
	collectionId: string | null
): void {
	if (!collectionId) return;
	const merged = materializeVars(state.pools, collectionId, {});
	for (const [key, value] of Object.entries(merged)) {
		if (!(key in vars)) vars[key] = value;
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
	postChain: PreOpChainItem[];
	collectionId: string | null;
	entries: HttpLoadtestStep["preRun"];
	postEntries: HttpLoadtestStep["postRun"];
	postOpsByFrequency: Record<LoadtestFrequency, HttpOp[]>;
	hasPostOps: boolean;
};

function prepareSteps(loadtest: HttpLoadtest): PreparedStep[] {
	return loadtest.steps.map((step) => {
		let chain: PreOpChainItem[] = [];
		let postChain: PreOpChainItem[] = [];
		if (step.kind === "ref" && step.requestId) {
			try {
				chain = listPreOpChain(step.requestId, step.caseId);
				postChain = listPostOpChain(step.requestId, step.caseId);
			} catch {
				chain = [];
				postChain = [];
			}
		}
		const aligned = alignPreRun(chain, step.preOps, step.preRun);
		const postAligned = alignPreRun(postChain, step.postOps, step.postRun);
		const postOpsByFrequency = {
			"once-all": enabledOps(postChain, step.postOps, postAligned.entries, "once-all"),
			"once-vu": enabledOps(postChain, step.postOps, postAligned.entries, "once-vu"),
			"every-iter": enabledOps(postChain, step.postOps, postAligned.entries, "every-iter")
		};
		return {
			step,
			chain,
			postChain,
			collectionId: stepCollectionId(step),
			entries: aligned.entries,
			postEntries: postAligned.entries,
			postOpsByFrequency,
			hasPostOps: Object.values(postOpsByFrequency).some((ops) => ops.length > 0)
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
	pools: LoadtestPools;
	postOnceAllDone: Set<string>;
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
		mergeCollectionVarsInto(state, vars, collectionId);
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
	input: HttpSendInput,
	frequency: LoadtestFrequency
): OpsRuntime {
	const sendSaved = makeSendSaved(state, vars, cookies);
	return {
		vars,
		url: input.url,
		headers: headerMapFromInput(input),
		method: String(input.method || "GET"),
		collectionId: prepared.collectionId ?? "",
		environmentId: state.environmentId,
		envKeys: new Set(Object.keys(state.pools.env)),
		collectionKeys: new Set(
			Object.keys(state.pools.collections.get(prepared.collectionId ?? "") ?? {})
		),
		tempKeys,
		logs: [],
		tests: [],
		persistVars: false,
		preIfThenFail: "skipRest",
		allowTempSet: frequency !== "once-all",
		allowCollectionSet: Boolean(prepared.collectionId),
		sendSaved,
		sendRequest: makeSendRequest(state, vars, cookies, prepared.collectionId ?? "", sendSaved)
	};
}

function commitRuntimeWrites(
	state: EngineState,
	prepared: PreparedStep,
	temp: Record<string, string>,
	before: Record<string, string>,
	runtime: OpsRuntime
): void {
	commitScopedWrites({
		pools: state.pools,
		collectionId: prepared.collectionId,
		temp,
		before,
		runtime: {
			...runtime,
			vars: {
				...runtime.vars,
				...(runtime.envWrites ?? {}),
				...(runtime.collectionWrites ?? {})
			},
			envKeys: new Set(Object.keys(runtime.envWrites ?? {})),
			collectionKeys: new Set(Object.keys(runtime.collectionWrites ?? {}))
		}
	});
	runtime.envWrites = {};
	runtime.collectionWrites = {};
}

async function runPhaseOps(
	state: EngineState,
	prepared: PreparedStep,
	phase: "pre" | "post",
	frequency: LoadtestFrequency,
	temp: Record<string, string>,
	tempKeys: Set<string>,
	cookies: MemoryCookieJar,
	response?: HttpResponseSnap,
	selectedOps?: HttpOp[]
): Promise<{failed: boolean; runtime: OpsRuntime}> {
	const vars = materializeVars(state.pools, prepared.collectionId, temp);
	const before = {...vars};
	const input = inputForStep(prepared.step, state.environmentId);
	const runtime = makeRuntime(state, prepared, vars, tempKeys, cookies, input, frequency);
	const ops =
		selectedOps ??
		enabledOps(
			phase === "pre" ? prepared.chain : prepared.postChain,
			phase === "pre" ? prepared.step.preOps : prepared.step.postOps,
			phase === "pre" ? prepared.entries : prepared.postEntries,
			frequency
		);
	if (ops.length === 0) return {failed: false, runtime};
	await runOps(ops, runtime, phase === "post" ? response : undefined);
	commitRuntimeWrites(state, prepared, temp, before, runtime);
	for (const key of runtime.tempKeys) tempKeys.add(key);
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
		state.metrics.pushSample({
			stepId: sample.stepId,
			kind: sample.kind,
			status: 0,
			durationMs: 0,
			message: sliceSample(sample.message)
		});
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
	const temp: Record<string, string> = {};
	const tempKeys = new Set<string>();
	const cookies = state.cookies;
	for (const prepared of state.prepared) {
		try {
			const {failed, runtime} = await runPhaseOps(
				state,
				prepared,
				"pre",
				"once-all",
				temp,
				tempKeys,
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
	const temp: Record<string, string> = {};
	const tempKeys = new Set<string>();
	const vuPostOnce = new Set<string>();
	try {
		for (const prepared of state.prepared) {
			try {
				const {failed} = await runPhaseOps(
					state,
					prepared,
					"pre",
					"once-vu",
					temp,
					tempKeys,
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
					const ran = await runPhaseOps(
						state,
						prepared,
						"pre",
						"every-iter",
						temp,
						tempKeys,
						cookies
					);
					runtime = ran.runtime;
					if (ran.failed) state.metrics.recordPreError();
				} catch {
					state.metrics.recordPreError();
					try {
						const input = inputForStep(prepared.step, state.environmentId);
						const vars = materializeVars(state.pools, prepared.collectionId, temp);
						runtime = makeRuntime(
							state,
							prepared,
							vars,
							tempKeys,
							cookies,
							input,
							"every-iter"
						);
					} catch {
						continue;
					}
				}

				if (!tryBeginMain(state)) break;
				let error: LoadtestErrorKind | null = null;
				let status = 0;
				let durationMs = 0;
				let sampleBody = "";
				const mainStart = Date.now();
				try {
					const input = inputForStep(prepared.step, state.environmentId);
					const assertions =
						prepared.step.kind === "ref"
							? [...(input.assertions ?? [])]
							: [...(prepared.step.assertions ?? [])];
					const assembled = assembleLite(input, runtime.vars, {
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
					const response = runtime.lastResponse;
					let postFailed = false;
					let postError: unknown = null;
					if (prepared.hasPostOps) {
						for (const frequency of ["once-all", "once-vu", "every-iter"] as const) {
							const ops = prepared.postOpsByFrequency[frequency];
							if (ops.length === 0) continue;
							if (frequency === "once-all") {
								if (state.postOnceAllDone.has(prepared.step.id)) continue;
								state.postOnceAllDone.add(prepared.step.id);
							}
							if (frequency === "once-vu" && vuPostOnce.has(prepared.step.id)) continue;
							try {
								const ran = await runPhaseOps(
									state,
									prepared,
									"post",
									frequency,
									temp,
									tempKeys,
									cookies,
									response,
									ops
								);
								runtime = ran.runtime;
								runtime.lastResponse = response;
								postFailed ||= ran.failed;
							} catch (err) {
								postError = err;
							} finally {
								if (frequency === "once-vu") vuPostOnce.add(prepared.step.id);
							}
							if (postError || runtime.stopAll) break;
						}
					}
					if (postError) {
						const statusCode = (postError as {statusCode?: number})?.statusCode;
						error =
							statusCode === 400
								? classifyMainError({status, assertionFailed: true})
								: classifyMainError({network: networkKind(postError)});
						sampleBody = errText(postError);
					} else {
						if (!runtime.stopAll) {
							// Keep this request's snapshot: rematerializing shared pools here can make
							// unchanged stale values look like assertion writes after another VU commits.
							const varsBeforeAssertions = {...runtime.vars};
							await runAssertions(assertions, runtime, response);
							commitRuntimeWrites(state, prepared, temp, varsBeforeAssertions, runtime);
						}
						const assertionFailed =
							postFailed || runtime.tests.some((test) => !test.passed);
						error = classifyMainError({status, assertionFailed});
					}
				} catch (err) {
					durationMs = Date.now() - mainStart;
					const network = networkKind(err);
					error = classifyMainError({network});
					sampleBody = errText(err);
				} finally {
					state.inFlight--;
				}
				if (error) {
					state.metrics.pushSample({
						stepId: prepared.step.id,
						kind: error,
						status,
						durationMs,
						message: sliceSample(sampleBody)
					});
				}
				state.metrics.recordMain(prepared.step.id, durationMs, error, status);
				state.completed++;
			}
			state.metrics.recordIteration(Date.now() - iterStart);
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	} catch {
		/* one VU must not abort waiting for the others */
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
			while (state.spawned < intended && !state.stopRequested && !stopNow(state)) {
				state.spawned++;
				vuPromises.push(runVu(state));
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			if (stopNow(state)) break;
			await new Promise<void>((resolve) => setTimeout(resolve, SPAWN_INTERVAL_MS));
		}
		await Promise.allSettled(vuPromises);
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
	networkAccess?: HttpNetworkAccess;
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
	const dispatcher = createKeepAliveDispatcher(loadtest.vuTarget, opts.networkAccess);
	const metrics = new RunMetrics(loadtest.steps.map((s) => s.id));
	const prepared = prepareSteps(loadtest);
	const collectionIds = [
		...new Set(
			prepared.map((item) => item.collectionId).filter((id): id is string => Boolean(id))
		)
	];
	const pools = seedLoadtestPools(opts.environmentId, collectionIds);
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
		pools,
		postOnceAllDone: new Set(),
		prepared,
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
