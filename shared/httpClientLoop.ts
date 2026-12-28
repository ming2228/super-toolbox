import type {Decimal} from "./precision.js";
export type LoopValue = null | string | number | bigint | InstanceType<typeof Decimal> | boolean | LoopValue[] | {[key: string]: LoopValue};
export type LoopVariable = {name: string; valueType: "text" | "json"; value: string};
export type LoopIndexRule = {name: string; arrayPath: string; mode: "increment" | "random"};
export type LoopCompareOp = "eq" | "neq" | "contains" | "notContains" | "exists" | "notExists" | "empty" | "notEmpty" | "gt" | "gte" | "lt" | "lte";
export type LoopConditionExpr = {source: "var"; key: string; op: LoopCompareOp; value?: string} | {join: "and" | "or"; items: LoopConditionExpr[]};
export type LoopKvItem = {key: string; value: string; enabled?: boolean; remark?: string};
export type LoopFormItem = {id: string; key: string; value: string; enabled?: boolean; kind: "text" | "file"};
export type LoopAuthMode = "none" | "bearer" | "basic" | "custom";
export type LoopRequestParams = {
	path: LoopKvItem[]; query: LoopKvItem[]; headers: LoopKvItem[];
	bodyMode: "none" | "json" | "raw" | "urlencoded" | "multipart";
	bodyText: string; formItems: LoopFormItem[];
	authMode: LoopAuthMode; auth: {scheme?: string; token?: string; username?: string; password?: string};
};
export type LoopConfig = {
	requestId: string; caseId: string | null; environmentId: string | null;
	variables: LoopVariable[]; indexRules: LoopIndexRule[];
	execution: {mode: "count" | "condition"; count: number; stopCondition: LoopConditionExpr; intervalMs: number; concurrency?: number; onError: "stop" | "continue"};
	requestParams: LoopRequestParams;
};
export type LoopSavedConfig = LoopConfig & {updateAt: number};
export type LoopActualRequest = {method: string; url: string; headers: Record<string,string>; body: string};
export type LoopNestedResult = {actualRequest: LoopActualRequest; status: number; headers: Record<string,string>; body: string; durationMs: number; truncated: boolean};
// Response truncation refers only to its body. LoopResult.truncated covers the whole iteration.
export type LoopResponse = {
	status: number; durationMs: number; headers: Record<string,string>; body: string; truncated: boolean;
	tests: {name: string; passed: boolean; error?: string}[]; logs: string[];
	actualRequest: LoopActualRequest; preRequests: LoopNestedResult[]; postRequests: LoopNestedResult[];
};
export type LoopAssertionStatus = "running" | "passed" | "failed" | "none" | "not-run";
export type LoopResult = {
	iteration: number; startedAt: number; durationMs: number;
	state: "running" | "finished" | "error" | "stopped";
	variables: Record<string,LoopValue>; postVariables: Record<string,LoopValue>;
	status: number | null; assertionStatus: LoopAssertionStatus;
	error: string | null; response: LoopResponse | null; truncated: boolean;
	partialResponse?: Partial<LoopResponse>;
};
export type LoopResultSummary = Omit<LoopResult,"response" | "postVariables" | "partialResponse">;
export type LoopResultsPage = {runId: string; page: number; pageSize: number; total: number; rows: LoopResultSummary[]};
export type LoopRunSnapshot = {
	id: string; requestId: string; caseId: string | null;
	state: "running" | "stopping" | "finished" | "stopped" | "error";
	stopReason: "count" | "condition" | "manual" | "error" | null;
	startedAt: number; finishedAt: number | null; completed: number; succeeded: number; failed: number;
	total: number | null; error: string | null;
	rows: LoopResultSummary[];
	resultCount: number;
};
