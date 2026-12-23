import type {ScriptBody, ScriptHeader} from "./httpClientScriptRequest.js";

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

export type HttpCollection = {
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

export type HttpFolder = {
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

export type HttpRequestSummary = {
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

export type HttpRequestCaseSummary = {id: string; name: string};

export type HttpRequest = {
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

export type HttpRequestCaseCreate = {
	requestId: string;
	name: string;
	method?: string;
	url?: string;
	path?: HttpKvItem[];
	query?: HttpKvItem[];
	headers?: HttpKvItem[];
	formItems?: HttpFormItem[];
	bodyMode?: HttpBodyMode;
	bodyText?: string;
	authMode?: HttpAuthMode;
	auth?: HttpAuth;
	timeoutMs?: number;
	preOps?: HttpOp[];
	postOps?: HttpOp[];
	assertions?: HttpAssertion[];
	preScript?: string;
	postScript?: string;
	bodyExample?: string;
};

export type HttpRequestCasePatch = Partial<Omit<HttpRequestCaseCreate, "requestId">>;

export type HttpRequestCreate = {
	collectionId: string;
	folderId: string | null;
	name: string;
	method: string;
	url: string;
	path?: HttpKvItem[];
	query?: HttpKvItem[];
	headers?: HttpKvItem[];
	formItems?: HttpFormItem[];
	bodyMode?: HttpBodyMode;
	bodyText?: string;
	authMode?: HttpAuthMode;
	auth?: HttpAuth;
	preScript?: string;
	postScript?: string;
	description?: string;
	exampleStatus?: number | null;
	exampleHeaders?: Record<string, string> | null;
	exampleBody?: string | null;
	bodyExample?: string;
	timeoutMs?: number;
	preOps?: HttpOp[];
	postOps?: HttpOp[];
	assertions?: HttpAssertion[];
	skipInheritPre?: string[];
	skipInheritPost?: string[];
	skipInheritHeaders?: string[];
};

export type HttpRequestPatch = Partial<Omit<HttpRequestCreate, "collectionId">>;

export type HttpCollectionPatch = {
	name?: string;
	mockEnabled?: boolean;
	mockPort?: number;
	preOps?: HttpOp[];
	postOps?: HttpOp[];
	headers?: HttpKvItem[];
};

export type HttpFolderPatch = {
	preOps?: HttpOp[];
	postOps?: HttpOp[];
	headers?: HttpKvItem[];
	skipInheritPre?: string[];
	skipInheritPost?: string[];
	skipInheritHeaders?: string[];
};

export type HttpEnvironment = {
	id: string;
	name: string;
	cookieAuto: boolean;
	updateAt: number;
};

export type HttpVarPublic = {
	key: string;
	isSecret: boolean;
	hasValue: boolean;
	value: string;
};

export type HttpEnvVarPut = {
	environmentId: string;
	key: string;
	value: string;
	isSecret?: boolean;
};

export type HttpEnvVarMatrixEnv = {
	id: string;
	name: string;
	values: Record<string, string>;
};

export type HttpEnvVarMatrix = {
	keys: string[];
	defaults: Record<string, string>;
	environments: HttpEnvVarMatrixEnv[];
};

export type HttpEnvVarMatrixRowPut = {
	key: string;
	defaultValue?: string;
	values: Record<string, string>;
};

export type HttpCollectionVarPut = {
	collectionId: string;
	key: string;
	value: string;
	isSecret?: boolean;
};

export type HttpVarRecord = {
	key: string;
	value: string;
	valueEnc: string;
	isSecret: boolean;
};

export type HttpNetworkAccess = "allow-loopback" | "deny-loopback";

export type HttpSendInput = {
	collectionId: string;
	environmentId: string | null;
	method: string;
	url: string;
	path?: HttpKvItem[];
	query: {key: string; value: string; enabled?: boolean}[];
	headers: {key: string; value: string; enabled?: boolean}[];
	formItems?: HttpFormItem[];
	bodyMode: HttpBodyMode;
	bodyText: string;
	authMode: HttpAuthMode;
	auth: HttpAuth;
	timeoutMs?: number;
	signal?: AbortSignal;
	mcp?: boolean;
	networkAccess?: HttpNetworkAccess;
	files?: {formItemId: string; filename: string; bytes: Uint8Array; contentType: string}[];
	preScript?: string;
	postScript?: string;
	preOps?: HttpOp[];
	postOps?: HttpOp[];
	assertions?: HttpAssertion[];
	requestId?: string;
	caseId?: string | null;
	skipProcessors?: boolean;
	/** Server-owned loop context; never accepted directly from HTTP payloads. */
	runtimeVars?: Record<string, string>;
	runtimeTempKeys?: Set<string>;
	onPrepared?: (request: HttpActualRequest, vars: Record<string, string>) => void;
	onPartialResult?: (result: Partial<HttpSendResult>) => void;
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
	mcpReadable?: boolean;
};

export type ScriptResult = {
	logs: string[];
	tests: {name: string; passed: boolean; error?: string}[];
	vars: Record<string, string>;
	url: string;
	headers: Record<string, string>;
	body?: ScriptBody;
	headerItems: ScriptHeader[];
};

export type PmResponse = {
	code: number;
	json: () => unknown;
	text: () => string;
	headers: Record<string, string>;
};

export type PmSendRequestFn = (arg: unknown) => Promise<PmResponse>;
