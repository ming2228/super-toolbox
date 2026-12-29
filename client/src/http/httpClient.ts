import type {LoopConfig, LoopSavedConfig, LoopRunSnapshot, LoopResult, LoopResultsPage} from "../../../shared/httpClientLoop.ts";
import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/httpClient");

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];
export type HttpBodyMode = "none" | "json" | "raw" | "urlencoded" | "multipart";
export type HttpAuthMode = "none" | "bearer" | "basic" | "custom";
export type HttpKvItem = {key: string; value: string; enabled?: boolean; remark?: string};
export type HttpFormItem = {
	id: string;
	key: string;
	value: string;
	enabled?: boolean;
	kind: "text" | "file";
};
export type HttpAuth = {scheme?: string; token?: string; username?: string; password?: string};

export type HttpAccess = {shared?: boolean; editor?: boolean; personal?: boolean; pathOnly?: boolean};
export type HttpChange = {
	key: string;
	id: string;
	parentId?: string | null;
	path: string[];
	pathIds?: string[];
	field: string;
	parameter?: string;
	before?: unknown;
	after?: unknown;
	conflict?: boolean;
	base?: unknown;
};
export type HttpOverview = {
	collections: {id: string; name: string; owner?: string; ownerName?: string; version: number; base?: number; mixed?: boolean}[];
	trash: {id: string; name: string; path: string | string[]; deletedAt: number}[];
	events: {by: string; version: number; title: string; at: number}[];
	merges: {id: string; by: string; title: string; status: string}[];
	stamp: string;
};
export type HttpField = Pick<HttpChange, "id" | "key" | "path" | "field" | "parameter"> & {
	hidden: boolean;
	overridden?: boolean;
	sharedValue?: unknown;
	value?: unknown;
};
export type HttpDiff = {
	fields: HttpField[];
	version: number;
	changes: HttpChange[];
	updates: HttpChange[];
	history: {version: number; at: number; title: string}[];
};
type HttpCollaborationRequest =
	| {action: "overview" | "stamp"}
	| {action: "diff"; collectionId: string; owner?: string}
	| {action: "history" | "restoreFields"; collectionId: string; version: number; target: number; keys?: string[]}
	| {action: "review"; mergeId: string}
	| {action: "restore" | "purge"; id: string}
	| {action: "visibility"; collectionId: string; version: number; key: string; hidden: boolean}
	| {action: "override"; collectionId: string; owner: string; version: number; key: string; value?: unknown; reset?: boolean}
	| {action: "publish" | "reset" | "submit" | "update"; collectionId: string; owner?: string; keys: string[]; title: string; version: number; keepPersonal?: boolean}
	| {action: "accept" | "reject"; mergeId: string; keys: string[]; title: string};

function collab<T = unknown>(body: HttpCollaborationRequest) {
	return defaultInstance.post<T>(BASE + "/collab", body);
}

export type HttpCollection = HttpAccess & {
	id: string;
	name: string;
	mockEnabled: boolean;
	mockPort: number;
	updateAt: number;
	preOps: HttpOp[];
	postOps: HttpOp[];
	headers: HttpKvItem[];
	swaggerSourceUrl: string | null;
	swaggerBasicUsername: string | null;
	swaggerBasicPassword: string | null;
};

export type HttpFolder = HttpAccess & {
	id: string;
	collectionId: string;
	parentId: string | null;
	name: string;
	sortOrder: number;
	updateAt: number;
	preOps: HttpOp[];
	postOps: HttpOp[];
	headers: HttpKvItem[];
	skipInheritPre: string[];
	skipInheritPost: string[];
	skipInheritHeaders: string[];
};

export type HttpRequestSummary = HttpAccess & {
	id: string;
	name: string;
	method: string;
	folderId: string | null;
	url: string;
	cases: HttpRequestCaseSummary[];
};

export type HttpExtract = {
	source: "body" | "header" | "custom";
	expr?: "jsonpath" | "regex";
	path?: string;
	varKey: string;
	headerName?: string;
	scope?: "env" | "collection" | "temp";
	value?: string;
};

export type HttpPrint =
	| {type: "status"}
	| {type: "time"}
	| {type: "body"}
	| {type: "header"; name: string}
	| {type: "jsonpath"; path: string}
	| {type: "text"; value: string};

export type HttpCompareOp =
	| "eq"
	| "neq"
	| "contains"
	| "notContains"
	| "exists"
	| "notExists"
	| "empty"
	| "notEmpty"
	| "gt"
	| "gte"
	| "lt"
	| "lte";

export type HttpConditionSource = "url" | "var" | "header" | "jsonpath" | "status" | "body" | "time";

export type HttpIfThen = "skipRest" | "fail";

export type HttpConditionLeaf = {
	source: HttpConditionSource;
	key?: string;
	op: HttpCompareOp;
	value?: string;
};

export type HttpCondition = HttpConditionLeaf;

export type HttpConditionGroup = {
	join: "and" | "or";
	items: HttpConditionExpr[];
};

export type HttpConditionExpr = HttpConditionLeaf | HttpConditionGroup;

export type HttpIfBranch =
	| {kind: "if"; cond: HttpConditionExpr; ops: HttpOp[]}
	| {kind: "elseIf"; cond: HttpConditionExpr; ops: HttpOp[]}
	| {kind: "else"; ops: HttpOp[]};

export type HttpSendRequestChild =
	| ({kind: "if"; then: HttpIfThen; cond?: HttpConditionExpr} & Partial<HttpConditionLeaf>)
	| ({kind: "extract"} & HttpExtract)
	| ({kind: "print"} & HttpPrint);

export type HttpOp = (
	| {type: "wait"; ms: number}
	| {type: "setVar"; scope: "env" | "collection" | "temp"; key: string; value: string}
	| {type: "setHeader"; key: string; value: string}
	| ({type: "extract"} & HttpExtract)
	| {
			type: "sendRequest";
			requestId: string;
			caseId?: string | null;
			ops?: HttpSendRequestChild[];
			extracts?: HttpExtract[];
			assertions?: HttpAssertion[];
			prints?: HttpPrint[];
	  }
	| {type: "script"; code: string}
	| {type: "print"; message: string}
	| ({type: "if"; then: HttpIfThen; cond?: HttpConditionExpr} & Partial<HttpConditionLeaf>)
	| {type: "ifBlock"; branches: HttpIfBranch[]}
) & {when?: HttpConditionExpr};

export type HttpAssertion =
	| {type: "status"; op: Extract<HttpCompareOp, "eq" | "neq" | "gt" | "gte" | "lt" | "lte">; value: number}
	| {type: "time"; op: Extract<HttpCompareOp, "lt" | "gt" | "lte" | "gte">; ms: number}
	| {type: "jsonpath"; path: string; op: HttpCompareOp; value?: string}
	| {type: "header"; name: string; op: HttpCompareOp; value?: string}
	| {
			type: "bodyContains";
			op?: Extract<HttpCompareOp, "contains" | "notContains" | "empty" | "eq" | "neq">;
			value?: string;
	  }
	| {type: "var"; key: string; op: HttpCompareOp; value?: string}
	| {type: "script"; code: string};

export type HttpRequestCaseSummary = HttpAccess & {id: string; name: string};

export type HttpRequestCase = {
	id: string;
	requestId: string;
	name: string;
	sortOrder: number;
	method: HttpMethod;
	url: string;
	path: HttpKvItem[];
	query: HttpKvItem[];
	headers: HttpKvItem[];
	formItems: HttpFormItem[];
	bodyMode: HttpBodyMode;
	bodyText: string;
	authMode: HttpAuthMode;
	auth: HttpAuth;
	timeoutMs: number;
	preOps: HttpOp[];
	postOps: HttpOp[];
	assertions: HttpAssertion[];
	preScript: string;
	postScript: string;
	bodyExample: string;
	updateAt: number;
};

export type HttpRequest = HttpAccess & {
	id: string;
	collectionId: string;
	folderId: string | null;
	name: string;
	method: HttpMethod;
	url: string;
	path: HttpKvItem[];
	query: HttpKvItem[];
	headers: HttpKvItem[];
	formItems: HttpFormItem[];
	bodyMode: HttpBodyMode;
	bodyText: string;
	authMode: HttpAuthMode;
	auth: HttpAuth;
	preScript: string;
	postScript: string;
	description: string;
	exampleStatus: number | null;
	exampleHeaders: Record<string, string> | null;
	exampleBody: string | null;
	bodyExample: string;
	timeoutMs: number;
	updateAt: number;
	preOps: HttpOp[];
	postOps: HttpOp[];
	assertions: HttpAssertion[];
	skipInheritPre: string[];
	skipInheritPost: string[];
	skipInheritHeaders: string[];
};

export type HttpRequestPatch = Partial<
	Omit<HttpRequest, "id" | "collectionId" | "updateAt">
> & {folderId?: string | null};

export type HttpEnvironment = {
	shared?: boolean;
	id: string;
	name: string;
	cookieAuto: boolean;
	updateAt: number;
};

export type HttpVarPublic = {
	key: string;
	isSecret: boolean;
	hasValue: boolean;
	value?: string;
};

export type HttpEnvVarMatrixEnv = {
	shared?: boolean;
	baseValues?: Record<string, string>;
	hiddenKeys?: string[];
	overrideKeys?: string[];
	id: string;
	name: string;
	values: Record<string, string>;
};

export type HttpEnvVarMatrix = {
	keys: string[];
	defaults: Record<string, string>;
	environments: HttpEnvVarMatrixEnv[];
};

export type HttpActualRequest = {
	method: string;
	url: string;
	headers: Record<string, string>;
	body: string;
};

export type HttpNestedSend = {
	actualRequest: HttpActualRequest;
	status: number;
	headers: Record<string, string>;
	body: string;
	durationMs: number;
	truncated: boolean;
};

export type HttpSendResult = {
	status: number;
	durationMs: number;
	headers: Record<string, string>;
	body: string;
	truncated: boolean;
	tests: {name: string; passed: boolean; error?: string}[];
	logs: string[];
	actualRequest: HttpActualRequest;
	preRequests: HttpNestedSend[];
	postRequests: HttpNestedSend[];
};

export type HttpSendSnapshot = {
	collectionId: string;
	method: string;
	url: string;
	headers: Record<string, string>;
	body: string;
	bodyMode: HttpBodyMode;
	authMode?: HttpAuthMode;
	auth?: HttpAuth;
};

export type HttpSendLog = {
	id: string;
	method: string;
	url: string;
	status: number | null;
	durationMs: number | null;
	createdAt: number;
	snapshot: HttpSendSnapshot | null;
};

export type HttpCookie = {
	id: string;
	name: string;
	value: string;
	domain: string;
	path: string;
};

export type HttpIoPlatform = "native" | "postman" | "apifox" | "openapi";
export type HttpZipAction = "create" | "skip" | "overwrite" | "rename";
export type HttpZipDecision = {
	kind: "collection" | "environment";
	name: string;
	action: HttpZipAction;
	suffix?: string;
};
export type HttpZipPreviewItem = {name: string; conflict: boolean};
export type HttpZipPreview = {
	importReceipt?: string;
	collections: HttpZipPreviewItem[];
	environments: HttpZipPreviewItem[];
};

export type HttpSendPayload = HttpRequestPatch & {
	id: string;
	caseId?: string | null;
	environmentId?: string | null;
	preOps?: HttpOp[];
	postOps?: HttpOp[];
	assertions?: HttpAssertion[];
};

export type LoadtestFrequency = "once-all" | "once-vu" | "every-iter";
export type LoadtestStepKind = "ref" | "manual";
export type LoadtestReportStatus = "finished" | "stopped" | "setup_failed";
export type LoadtestErrorKind = "connect" | "timeout" | "http_4xx" | "http_5xx" | "assertion";

export type LoadtestLocalOp = HttpOp & {id: string};

export type LoadtestPreRunEntry = {
	key: string;
	source: "collection" | "folder" | "request" | "case" | "step";
	sourceId: string;
	opIndex: number;
	enabled: boolean;
	frequency: LoadtestFrequency;
	fingerprint?: string;
};

export type HttpLoadtestStep = {
	id: string;
	loadtestId: string;
	sortOrder: number;
	kind: LoadtestStepKind;
	requestId: string | null;
	caseId: string | null;
	name: string;
	method: HttpMethod | string;
	url: string;
	path: HttpKvItem[];
	query: HttpKvItem[];
	headers: HttpKvItem[];
	formItems: HttpFormItem[];
	bodyMode: HttpBodyMode;
	bodyText: string;
	authMode: HttpAuthMode;
	auth: HttpAuth;
	timeoutMs: number;
	preOps: LoadtestLocalOp[];
	assertions: HttpAssertion[];
	preRun: LoadtestPreRunEntry[];
	postOps: LoadtestLocalOp[];
	postRun: LoadtestPreRunEntry[];
};

export type HttpLoadtest = {
	id: string;
	name: string;
	sortOrder: number;
	updateAt: number;
	vuTarget: number;
	rampSeconds: number;
	durationSeconds: number | null;
	maxRequests: number | null;
	steps: HttpLoadtestStep[];
};

export type HttpLoadtestPatch = {
	name?: string;
	vuTarget?: number;
	rampSeconds?: number;
	durationSeconds?: number | null;
	maxRequests?: number | null;
	steps?: Array<Partial<HttpLoadtestStep> & {kind: LoadtestStepKind; sortOrder: number}>;
};

export type LoadtestErrorKinds = Record<LoadtestErrorKind, number>;

export type LoadtestErrorSample = {
	stepId: string;
	kind: LoadtestErrorKind;
	status: number;
	durationMs: number;
	message: string;
};

export type LoadtestSeriesPoint = {
	t: number;
	completed: number;
	failed: number;
	activeVus: number;
	p95?: number | null;
	errorRate?: number | null;
};

export type LoadtestStepSnapshot = {
	completed: number;
	failed: number;
	p50: number | null;
	p95: number | null;
	p99: number | null;
	instantQps: number | null;
	errorRate: number | null;
	min?: number | null;
	avg?: number | null;
	max?: number | null;
	errorKinds?: LoadtestErrorKinds;
	statusCounts?: Record<string, number>;
};

export type LoadtestSnapshot = {
	running: boolean;
	loadtestId?: string;
	name?: string;
	elapsedMs: number;
	activeVus: number;
	completed: number;
	failed: number;
	preErrorCount: number;
	instantQps: number | null;
	cumulativeQps: number | null;
	errorRate: number | null;
	p50: number | null;
	p95: number | null;
	p99: number | null;
	min?: number | null;
	avg?: number | null;
	max?: number | null;
	errorKinds?: LoadtestErrorKinds;
	statusCounts: Record<string, number>;
	steps: Record<string, LoadtestStepSnapshot>;
	iteration: {p50: number | null; p95: number | null; p99: number | null};
	series: LoadtestSeriesPoint[];
};

export type HttpLoadtestReport = {
	id: string;
	loadtestId: string;
	createdAt: number;
	finishedAt: number;
	status: LoadtestReportStatus;
	environmentName: string | null;
	configSnapshot: unknown;
	summary: unknown;
	series: unknown;
	samples: unknown;
};

function listCollections() {
	return defaultInstance.get<HttpCollection[]>(BASE + "/collections");
}

function createCollection(name: string) {
	return defaultInstance.post<HttpCollection>(BASE + "/collections", {name});
}

function patchCollection(
	id: string,
	body: {
		name?: string;
		mockEnabled?: boolean;
		mockPort?: number;
		preOps?: HttpOp[];
		postOps?: HttpOp[];
		headers?: HttpKvItem[];
		swaggerSourceUrl?: string;
		swaggerBasicUsername?: string;
		swaggerBasicPassword?: string;
	}
) {
	return defaultInstance.patch<HttpCollection>(BASE + `/collections/${encodeURIComponent(id)}`, body);
}

function deleteCollection(id: string) {
	return defaultInstance.delete<null>(BASE + `/collections/${encodeURIComponent(id)}`);
}

function getTree(collectionId: string) {
	return defaultInstance.get<{folders: HttpFolder[]; requests: HttpRequestSummary[]}>(
		BASE + `/collections/${encodeURIComponent(collectionId)}/tree`
	);
}

function createFolder(body: {collectionId: string; parentId: string | null; name: string}) {
	return defaultInstance.post<HttpFolder>(BASE + "/folders", body);
}

function patchFolder(
	id: string,
	body: {
		preOps?: HttpOp[];
		postOps?: HttpOp[];
		headers?: HttpKvItem[];
		skipInheritPre?: string[];
		skipInheritPost?: string[];
		skipInheritHeaders?: string[];
	}
) {
	return defaultInstance.patch<HttpFolder>(BASE + `/folders/${encodeURIComponent(id)}`, body);
}

function deleteFolder(id: string) {
	return defaultInstance.delete<null>(BASE + `/folders/${encodeURIComponent(id)}`);
}

function createRequest(body: {
	collectionId: string;
	folderId: string | null;
	name: string;
	method: string;
	url?: string;
}) {
	return defaultInstance.post<HttpRequest>(BASE + "/requests", body);
}

function getRequest(id: string) {
	return defaultInstance.get<HttpRequest>(BASE + `/requests/${encodeURIComponent(id)}`);
}

function updateRequest(id: string, body: HttpRequestPatch) {
	return defaultInstance.put<HttpRequest>(BASE + `/requests/${encodeURIComponent(id)}`, body);
}

function deleteRequest(id: string) {
	return defaultInstance.delete<null>(BASE + `/requests/${encodeURIComponent(id)}`);
}

function createCase(requestId: string, body: {name: string}) {
	return defaultInstance.post<HttpRequestCase>(
		BASE + `/requests/${encodeURIComponent(requestId)}/cases`,
		body
	);
}

function getCase(id: string) {
	return defaultInstance.get<HttpRequestCase>(BASE + `/cases/${encodeURIComponent(id)}`);
}

function updateCase(id: string, body: Partial<Omit<HttpRequestCase, "id" | "requestId" | "updateAt" | "sortOrder">>) {
	return defaultInstance.put<HttpRequestCase>(BASE + `/cases/${encodeURIComponent(id)}`, body);
}

function deleteCase(id: string) {
	return defaultInstance.delete<null>(BASE + `/cases/${encodeURIComponent(id)}`);
}

function listEnvironments() {
	return defaultInstance.get<{environments: HttpEnvironment[]; activeId: string | null}>(
		BASE + "/environments"
	);
}

function createEnvironment(name: string, vars?: {key: string; value: string}[]) {
	return defaultInstance.post<HttpEnvironment>(BASE + "/environments", {name, vars});
}

function setActiveEnvironment(id: string | null) {
	return defaultInstance.put<{activeId: string | null}>(BASE + "/environments/active", {id});
}

function listEnvVarMatrix() {
	return defaultInstance.get<HttpEnvVarMatrix>(BASE + "/envVarMatrix");
}

function putEnvVarMatrix(
	rows: {
		key: string;
		defaultValue?: string;
		values: Record<string, string>;
		hidden?: Record<string, boolean>;
		overridden?: Record<string, boolean>;
	}[]
) {
	return defaultInstance.put<HttpEnvVarMatrix>(BASE + "/envVarMatrix", {rows});
}

function listEnvVars(id: string) {
	return defaultInstance.get<HttpVarPublic[]>(BASE + `/environments/${encodeURIComponent(id)}/vars`);
}

function putEnvVars(id: string, vars: {key: string; value: string}[]) {
	return defaultInstance.put<HttpVarPublic[]>(
		BASE + `/environments/${encodeURIComponent(id)}/vars`,
		vars
	);
}

function deleteEnvVar(id: string, key: string) {
	return defaultInstance.delete<HttpVarPublic[]>(
		BASE + `/environments/${encodeURIComponent(id)}/vars/${encodeURIComponent(key)}`
	);
}

function patchEnvironment(id: string, body: {cookieAuto?: boolean}) {
	return defaultInstance.patch<HttpEnvironment>(
		BASE + `/environments/${encodeURIComponent(id)}`,
		body
	);
}

function getCookies(id: string) {
	return defaultInstance.get<{cookieAuto: boolean; cookies: HttpCookie[]}>(
		BASE + `/environments/${encodeURIComponent(id)}/cookies`
	);
}

function patchCookies(id: string, body: {clear?: boolean; cookieAuto?: boolean}) {
	return defaultInstance.patch<{cookieAuto: boolean}>(
		BASE + `/environments/${encodeURIComponent(id)}/cookies`,
		body
	);
}

function createCookie(envId: string, body: Omit<HttpCookie, "id">) {
	return defaultInstance.post<HttpCookie>(
		BASE + `/environments/${encodeURIComponent(envId)}/cookies`,
		body
	);
}

function updateCookie(envId: string, cookieId: string, body: Omit<HttpCookie, "id">) {
	return defaultInstance.put<HttpCookie>(
		BASE + `/environments/${encodeURIComponent(envId)}/cookies/${encodeURIComponent(cookieId)}`,
		body
	);
}

function deleteCookie(envId: string, cookieId: string) {
	return defaultInstance.delete<null>(
		BASE + `/environments/${encodeURIComponent(envId)}/cookies/${encodeURIComponent(cookieId)}`
	);
}

function listCollectionVars(id: string) {
	return defaultInstance.get<HttpVarPublic[]>(
		BASE + `/collections/${encodeURIComponent(id)}/vars`
	);
}

function putCollectionVars(id: string, vars: {key: string; value: string}[]) {
	return defaultInstance.put<HttpVarPublic[]>(
		BASE + `/collections/${encodeURIComponent(id)}/vars`,
		vars
	);
}

function deleteCollectionVar(id: string, key: string) {
	return defaultInstance.delete<HttpVarPublic[]>(
		BASE + `/collections/${encodeURIComponent(id)}/vars/${encodeURIComponent(key)}`
	);
}

function send(payload: HttpSendPayload, files?: {id: string; file: File}[], signal?: AbortSignal) {
	const config = {timeout: 0 as const, signal};
	if (files && files.length > 0) {
		const fd = new FormData();
		fd.append("payload", JSON.stringify(payload));
		for (const item of files) {
			fd.append(`__file_${item.id}`, item.file, item.file.name);
		}
		return defaultInstance.post<HttpSendResult>(BASE + "/send", fd, config);
	}
	return defaultInstance.post<HttpSendResult>(BASE + "/send", payload, config);
}

function sendSnapshot(
	body: {snapshot: HttpSendSnapshot; environmentId?: string | null},
	signal?: AbortSignal
) {
	return defaultInstance.post<HttpSendResult>(BASE + "/sendSnapshot", body, {
		timeout: 0,
		signal
	});
}

function exportZip(body: {
	collectionIds: string[];
	environmentIds: string[];
	password: string;
	confirmPassword: string;
	platform: HttpIoPlatform;
}) {
	return defaultInstance.post<{base64: string}>(BASE + "/export", body);
}

function previewImport(body: {base64: string; password?: string; platform: HttpIoPlatform}) {
	return defaultInstance.post<HttpZipPreview>(BASE + "/import/preview?receipt=1", body);
}

function cancelImport(importReceipt: string) {
	return defaultInstance.post<null>(BASE + "/import/cancel", {importReceipt});
}

function commitImport(body: ({base64: string} | {importReceipt: string}) & {
	password?: string;
	platform: HttpIoPlatform;
	decisions: HttpZipDecision[];
}) {
	return defaultInstance.post<null>(BASE + "/import/commit", body);
}

function previewImportFromUrl(body: {url: string; username?: string; password?: string}) {
	return defaultInstance.post<HttpZipPreview>(BASE + "/import/fromUrl/preview", body);
}

function commitImportFromUrl(body: {
	url: string;
	username?: string;
	password?: string;
	decisions: HttpZipDecision[];
}) {
	return defaultInstance.post<null>(BASE + "/import/fromUrl/commit", body);
}

export type HttpSwaggerOrphanRequest = {
	name: string;
	method: string;
	url: string;
	folderPath: string[];
};

function refreshSwagger(id: string) {
	return defaultInstance.post<null>(BASE + `/collections/${encodeURIComponent(id)}/refreshSwagger`);
}

function previewSwaggerPrune(id: string) {
	return defaultInstance.get<HttpSwaggerOrphanRequest[]>(
		BASE + `/collections/${encodeURIComponent(id)}/swaggerOrphans`
	);
}

function pruneSwagger(id: string) {
	return defaultInstance.post<{deleted: number}>(
		BASE + `/collections/${encodeURIComponent(id)}/pruneSwagger`
	);
}

function listLogs() {
	return defaultInstance.get<HttpSendLog[]>(BASE + "/logs");
}

function getLatestResponse(requestId: string, caseId: string | null, signal: AbortSignal) {
	return defaultInstance.get<HttpSendResult | null>(
		BASE + "/logs/latest",
		caseId ? {requestId, caseId} : {requestId},
		{signal}
	);
}

function listLoadtests() {
	return defaultInstance.get<HttpLoadtest[]>(BASE + "/loadtests");
}
function createLoadtest() {
	return defaultInstance.post<HttpLoadtest>(BASE + "/loadtests", {});
}
function getLoadtest(id: string) {
	return defaultInstance.get<HttpLoadtest>(BASE + `/loadtests/${encodeURIComponent(id)}`);
}
function patchLoadtest(id: string, body: HttpLoadtestPatch) {
	return defaultInstance.patch<HttpLoadtest>(BASE + `/loadtests/${encodeURIComponent(id)}`, body);
}
function deleteLoadtest(id: string) {
	return defaultInstance.delete<null>(BASE + `/loadtests/${encodeURIComponent(id)}`);
}
function inheritPreview(
	id: string,
	query: {requestId: string; caseId?: string | null; stepId?: string}
) {
	const q = new URLSearchParams({requestId: query.requestId});
	if (query.caseId) q.set("caseId", query.caseId);
	if (query.stepId) q.set("stepId", query.stepId);
	return defaultInstance.get<{
		chain: unknown;
		aligned: {entries?: LoadtestPreRunEntry[]; inheritChanged?: boolean};
		postChain?: unknown;
		postAligned?: {entries?: LoadtestPreRunEntry[]; inheritChanged?: boolean};
	}>(BASE + `/loadtests/${encodeURIComponent(id)}/inherit-preview?${q.toString()}`);
}
function startLoadtest(id: string, environmentId: string | null) {
	return defaultInstance.post<LoadtestSnapshot>(BASE + `/loadtests/${encodeURIComponent(id)}/start`, {
		environmentId
	});
}
function stopLoadtest() {
	return defaultInstance.post<null>(BASE + "/loadtests/run/stop");
}
function currentLoadtestRun() {
	return defaultInstance.get<LoadtestSnapshot | null>(BASE + "/loadtests/run/current");
}
function listLoadtestReports(id: string) {
	return defaultInstance.get<HttpLoadtestReport[]>(BASE + `/loadtests/${encodeURIComponent(id)}/reports`);
}
function getLoadtestReport(id: string, reportId: string) {
	return defaultInstance.get<HttpLoadtestReport>(
		BASE + `/loadtests/${encodeURIComponent(id)}/reports/${encodeURIComponent(reportId)}`
	);
}
function deleteLoadtestReport(id: string, reportId: string) {
	return defaultInstance.delete<null>(
		BASE + `/loadtests/${encodeURIComponent(id)}/reports/${encodeURIComponent(reportId)}`
	);
}

function getLoopLimits() { return defaultInstance.get<{maxConcurrency:number}>(BASE + "/loop/limits"); }
function getLoopConfig() { return defaultInstance.get<LoopSavedConfig | null>(BASE + "/loop/config"); }
function saveLoopConfig(config: LoopConfig) { return defaultInstance.put<LoopSavedConfig>(BASE + "/loop/config", config); }
function startLoop(config: LoopConfig, files?: {id: string; file: File}[]) {
 if (files?.length) {
  const body = new FormData(); body.append("payload", JSON.stringify({config}));
  for (const {id,file} of files) body.append(`__file_${id}`,file,file.name);
  return defaultInstance.post<LoopRunSnapshot>(BASE + "/loop/start",body);
 }
 return defaultInstance.post<LoopRunSnapshot>(BASE + "/loop/start", {config});
}
function currentLoop(requestId: string, caseId?: string | null) {
 const query=new URLSearchParams({requestId,caseId:caseId??""});
 return defaultInstance.get<LoopRunSnapshot | null>(BASE + "/loop/current?" + query);
}
function getLoopRun(id: string) { return defaultInstance.get<LoopRunSnapshot>(BASE + `/loop/runs/${encodeURIComponent(id)}`); }
function stopLoop(id: string) { return defaultInstance.post<LoopRunSnapshot>(BASE + `/loop/runs/${encodeURIComponent(id)}/stop`); }
function getLoopResult(id: string, iteration: number, signal?:AbortSignal) { return defaultInstance.get<LoopResult>(BASE + `/loop/runs/${encodeURIComponent(id)}/results/${iteration}`,undefined,{signal}); }
function getLoopBody(id:string,iteration:number,signal:AbortSignal) {
 return defaultInstance.get<Pick<LoopResult,"iteration"|"state"|"truncated"|"partialResponse"|"response">>(
  BASE + `/loop/runs/${encodeURIComponent(id)}/results/${iteration}?bodyOnly=1`,undefined,{signal});
}
function getLoopIterations(id:string,count:number,signal:AbortSignal) {
 // Older servers ignore iterations and return the row at the requested rank.
 return defaultInstance.get<LoopResultsPage | {runId:string;total:number;gaps:{first:number;last:number}[]}>(
  BASE + `/loop/runs/${encodeURIComponent(id)}/results?iterations=1&page=${count}&pageSize=1`,undefined,{signal});
}
function getLoopResults(id: string, page = 1, pageSize = 20, signal?:AbortSignal) {
 const query=new URLSearchParams({page:String(page),pageSize:String(pageSize)});
 return defaultInstance.get<LoopResultsPage>(BASE + `/loop/runs/${encodeURIComponent(id)}/results?${query}`,undefined,{signal});
}

export default {
	collab,
 getLoopLimits, getLoopConfig, saveLoopConfig, startLoop, currentLoop, getLoopRun, stopLoop, getLoopResult, getLoopResults, getLoopBody, getLoopIterations,
	listCollections,
	createCollection,
	patchCollection,
	deleteCollection,
	getTree,
	createFolder,
	patchFolder,
	deleteFolder,
	createRequest,
	getRequest,
	updateRequest,
	deleteRequest,
	createCase,
	getCase,
	updateCase,
	deleteCase,
	listEnvironments,
	createEnvironment,
	setActiveEnvironment,
	listEnvVarMatrix,
	putEnvVarMatrix,
	listEnvVars,
	putEnvVars,
	deleteEnvVar,
	patchEnvironment,
	getCookies,
	patchCookies,
	createCookie,
	updateCookie,
	deleteCookie,
	listCollectionVars,
	putCollectionVars,
	deleteCollectionVar,
	send,
	sendSnapshot,
	exportZip,
	previewImport,
	cancelImport,
	commitImport,
	previewImportFromUrl,
	commitImportFromUrl,
	refreshSwagger,
	previewSwaggerPrune,
	pruneSwagger,
	listLogs,
	getLatestResponse,
	listLoadtests,
	createLoadtest,
	getLoadtest,
	patchLoadtest,
	deleteLoadtest,
	inheritPreview,
	startLoadtest,
	stopLoadtest,
	currentLoadtestRun,
	listLoadtestReports,
	getLoadtestReport,
	deleteLoadtestReport
};
