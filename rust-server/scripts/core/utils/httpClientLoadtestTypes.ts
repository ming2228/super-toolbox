import type {
	HttpAssertion,
	HttpAuth,
	HttpAuthMode,
	HttpBodyMode,
	HttpFormItem,
	HttpKvItem,
	HttpMethod,
	HttpOp
} from "./httpClientTypes.js";

export type LoadtestFrequency = "once-all" | "once-vu" | "every-iter";
export type LoadtestStepKind = "ref" | "manual";
export type LoadtestReportStatus = "finished" | "stopped" | "setup_failed";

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
