import {precisionBundle} from "./precisionBundle.mjs";
import {quickBatchInput} from "./databaseJson.ts";
import variant from "@jitl/quickjs-singlefile-cjs-release-sync";
import {newQuickJSWASMModuleFromVariant, Scope} from "quickjs-emscripten-core";
import {originalPositionFor, TraceMap} from "@jridgewell/trace-mapping";

function scriptError(message: string, line?: number) {
	return Object.assign(new Error(message.slice(0, 2000)), {line});
}

async function compileTypeScript(body: string) {
	const {default: ts} = await import("typescript");
	const result = ts.transpileModule(body, {
		reportDiagnostics: true,
		compilerOptions: {target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.ESNext, sourceMap:true}
	});
	const diagnostic = result.diagnostics?.find(item => item.category === ts.DiagnosticCategory.Error);
	if (diagnostic) {
		const line = diagnostic.file?.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line;
		throw scriptError(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"), line || 1);
	}
	return {js:result.outputText, map:result.sourceMapText && new TraceMap(result.sourceMapText)};
}

// Runs inside QuickJS. Keep the source separate from executable code and capture
// JSON methods before the script can replace globals.
const precisionSource = precisionBundle();
const runner = `((write, nativeParse) => {
	const {parse, stringify} = JSON;
	function format(value) {
		if (typeof value === "string") return value;
		try { return stringify(value) ?? String(value); }
		catch { return String(value); }
	}
	globalThis.console = {};
	for (const level of ["log", "info", "debug", "warn", "error"]) {
		console[level] = (...args) => {
			const prefix = level === "log" ? "" : "[" + level + "] ";
			write((prefix + args.map(format).join(" ")).slice(0, 1000));
		};
	}
	return (transform, source, strings) => {
		// Pool entries are only strings. JSON quoting preserves embedded NULs
		// and lone surrogates across the VM's UTF-8 string boundary.
		const pool = strings && nativeParse(strings);
		const value = transform(parse(source, pool && ((_, item) =>
			typeof item === "string" && item.charCodeAt(0) === 0 ? pool[item.slice(1)] : item)));
		if (typeof value?.then === "function") throw Error("脚本需要同步返回 JSON，不支持 Promise");
		const result = stringify(value);
		if (result === undefined) throw Error("请用 return 返回可转换为 JSON 的值");
		return result;
	};
})`;

export async function quickScript(language: "javascript" | "typescript", code: string, source: string, logs: string[]): Promise<string> {
	return (await quickSession(language))(code,source,logs);
}

// One module per worker job. Never share a runtime, JS handles, globals or
// pending jobs between batches. Only translated source and maps are reusable.
export async function quickSession(language: "javascript" | "typescript") {
	const engine = await newQuickJSWASMModuleFromVariant(variant);
	const scripts = new Map<string, Awaited<ReturnType<typeof compileTypeScript>>>();
	return async (code:string, source:string, logs:string[] = []) => {
		let compiled = scripts.get(code);
		if (!compiled) {
			const body = `(function transform(data) {\n${code}\n})`;
			compiled = language === "typescript" ? await compileTypeScript(body) : {js:body, map:undefined};
			// One entry per pipeline stage. Preview wrappers can change with the remaining quota.
			if (scripts.size >= 3) scripts.delete(scripts.keys().next().value!);
			scripts.set(code, compiled);
		}
		return runQuick(engine,compiled,code,source,logs);
	};
}

function runQuick(engine:Awaited<ReturnType<typeof newQuickJSWASMModuleFromVariant>>,
	{js,map}:Awaited<ReturnType<typeof compileTypeScript>>, code:string, source:string, logs:string[]) {
	const batch = code.startsWith("// database batch\n") ? quickBatchInput(source) : undefined;
	return Scope.withScope(scope => {
		const vm = scope.manage(engine.newContext());
		vm.runtime.setMemoryLimit(64 * 1024 * 1024);
		vm.runtime.setMaxStackSize(512 * 1024);
		const deadline = performance.now() + 2000;
		vm.runtime.setInterruptHandler(() => performance.now() >= deadline);
		const write = scope.manage(vm.newFunction("write", value => {
			if (logs.length < 100 && value && vm.typeof(value) === "string") {
				logs.push(vm.getString(value).slice(0, 1000));
			}
		}));
		try {
			const nativeParse = scope.manage(vm.unwrapResult(vm.evalCode("JSON.parse")));
			scope.manage(vm.unwrapResult(vm.evalCode(precisionSource, "precision.js")));
			const factory = scope.manage(vm.unwrapResult(vm.evalCode(runner)));
			const run = scope.manage(vm.unwrapResult(vm.callFunction(factory, vm.undefined, write,nativeParse)));
			const input = scope.manage(vm.newString(batch?.compact ?? source));
			const pool = batch ? scope.manage(vm.newString(JSON.stringify([...batch.pool.keys()]))) : vm.undefined;
			const transform = scope.manage(vm.unwrapResult(vm.evalCode(js, "transform.js", {type:"global", strict:true})));
			const result = scope.manage(vm.unwrapResult(vm.callFunction(run, vm.undefined, transform, input, pool)));
			return vm.getString(result);
		} catch (error) {
			if (performance.now() >= deadline) throw scriptError("脚本运行超时（2 秒）");
			if (!(error instanceof Error)) throw error;
			const match = /transform\.js:(\d+):(\d+)/.exec(error.stack ?? "");
			if (!match) throw scriptError(error.message);
			const position = {line:Number(match[1]), column:Number(match[2]) - 1};
			const line = (map && originalPositionFor(map, position).line) || position.line;
			// The function wrapper occupies the first line.
			throw scriptError(error.message, Math.max(1, Math.min(line - 1, code.split("\n").length)));
		}
	});
}
