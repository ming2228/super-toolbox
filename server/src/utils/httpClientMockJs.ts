import {createRequire} from "node:module";
import {interpolateTemplates} from "./httpClientVars.js";

const require = createRequire(import.meta.url);
const Mock = require("better-mock") as {mock: (template: unknown) => unknown};

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function runMock(template: unknown): unknown {
	try {
		return Mock.mock(template);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw httpError(400, `Mock.js 展开失败：${detail}`);
	}
}

function applyMockString(text: string): string {
	if (!text.includes("@")) return text;
	const out = runMock({__s: text}) as {__s: string};
	return String(out.__s);
}

export function applyMockJs(text: string): string {
	const trimmed = text.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(text);
			return JSON.stringify(runMock(parsed));
		} catch (err) {
			if (err && typeof err === "object" && "statusCode" in err) throw err;
		}
	}
	return applyMockString(text);
}

export function mockThenInterpolate(text: string, vars: Record<string, string>): string {
	return interpolateTemplates(applyMockJs(text), vars);
}
