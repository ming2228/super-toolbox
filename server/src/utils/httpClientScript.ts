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

export type PmResponse = {
	code: number;
	json: () => unknown;
	text: () => string;
	headers: Record<string, string>;
};

export type PmSendRequestFn = (arg: unknown) => Promise<PmResponse>;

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

export async function runHttpScript(
	kind: "pre" | "post",
	code: string,
	ctx: ScriptCtx,
	sendRequest?: PmSendRequestFn
): Promise<ScriptResult> {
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
	const pmSend: PmSendRequestFn =
		sendRequest ??
		(async () => {
			throw httpError(400, "pm.sendRequest 不可用");
		});
	const pm = {
		environment: {
			get: (k: string) => vars[k],
			set: (k: string, v: string) => {
				vars[String(k)] = String(v);
			}
		},
		request,
		response,
		test: async (name: string, fn: () => unknown) => {
			try {
				await fn();
				tests.push({name, passed: true});
			} catch (e) {
				tests.push({name, passed: false, error: String(e)});
			}
		},
		sendRequest: pmSend,
		console: consoleObj
	};
	const sandbox = vm.createContext({
		pm,
		console: consoleObj,
		setTimeout,
		clearTimeout,
		Promise
	});
	try {
		const script = new vm.Script(`(async () => {\n${code}\n})()`, {
			filename: kind === "pre" ? "preScript" : "postScript"
		});
		const pending = script.runInContext(sandbox, {timeout: SCRIPT_TIMEOUT_MS});
		if (pending && typeof (pending as Promise<unknown>).then === "function") {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					pending,
					new Promise((_, reject) => {
						timer = setTimeout(
							() => reject(httpError(400, "脚本失败: timed out")),
							SCRIPT_TIMEOUT_MS
						);
					})
				]);
			} finally {
				if (timer) clearTimeout(timer);
			}
		}
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (e && typeof e === "object" && "statusCode" in e) throw e;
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
