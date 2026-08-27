import vm from "node:vm";

const SCRIPT_TIMEOUT_MS = 3000;

export type ScriptCtx = {
	vars: Record<string, string>;
	url: string;
	headers: Record<string, string>;
	method: string;
	response?: {status: number; body: string};
};

export type ScriptResult = {
	logs: string[];
	tests: {name: string; passed: boolean; error?: string}[];
	vars: Record<string, string>;
	url: string;
	headers: Record<string, string>;
};

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function asHeaderRecord(raw: unknown): Record<string, string> {
	if (!raw || typeof raw !== "object") return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (v == null) continue;
		out[String(k)] = String(v);
	}
	return out;
}

export function runHttpScript(kind: "pre" | "post", code: string, ctx: ScriptCtx): ScriptResult {
	const logs: string[] = [];
	const tests: ScriptResult["tests"] = [];
	const vars: Record<string, string> = {...ctx.vars};
	const request = {
		url: ctx.url,
		method: ctx.method,
		headers: {...ctx.headers}
	};
	const response =
		kind === "post" && ctx.response
			? {
					code: ctx.response.status,
					text: () => ctx.response!.body,
					json: () => JSON.parse(ctx.response!.body)
				}
			: undefined;
	const consoleObj = {
		log: (...a: unknown[]) => {
			logs.push(a.map(String).join(" "));
		}
	};
	const pm = {
		environment: {
			get: (k: string) => vars[k],
			set: (k: string, v: string) => {
				vars[String(k)] = String(v);
			}
		},
		request,
		response,
		test: (name: string, fn: () => void) => {
			try {
				fn();
				tests.push({name, passed: true});
			} catch (e) {
				tests.push({name, passed: false, error: String(e)});
			}
		},
		console: consoleObj
	};
	const sandbox = vm.createContext({pm, console: consoleObj});
	try {
		const script = new vm.Script(code, {filename: kind === "pre" ? "preScript" : "postScript"});
		script.runInContext(sandbox, {timeout: SCRIPT_TIMEOUT_MS});
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		throw httpError(400, `脚本失败: ${msg}`);
	}
	return {
		logs,
		tests,
		vars,
		url: String(request.url),
		headers: asHeaderRecord(request.headers)
	};
}
