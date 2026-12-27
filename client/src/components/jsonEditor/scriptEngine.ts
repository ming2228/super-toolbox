import {runtimeBytes, type OptionalLanguage} from "./scriptRuntimes.ts";

export const languages = {
	javascript: "JavaScript", typescript: "TypeScript", lua: "Lua", python: "Python", php: "PHP", ruby: "Ruby"
};
export type Language = keyof typeof languages;
type BuiltinLanguage = Exclude<Language, OptionalLanguage>;
export function isBuiltin(language:Language): language is BuiltinLanguage {
	return language === "javascript" || language === "typescript" || language === "lua";
}
export type ScriptInput = {code: string; source: string} & (
	{language: OptionalLanguage; bytes: ArrayBuffer} | {language: BuiltinLanguage}
);
export type WorkerInput = ScriptInput | {formatOnly:true; source:string};
export type ScriptOutcome = {logs:string[]} & ({result:string} | {error:string; line?:number});

export async function runScript(language:Language, code:string, source:string, signal:AbortSignal) {
	if (source.length > 16 * 1024 * 1024 || code.length > 256 * 1024) throw Error("源数据最多 16M 字符，脚本最多 256K 字符");
	const input: ScriptInput = isBuiltin(language)
		? {language, code, source} : {language, code, source, bytes:await runtimeBytes(language)};
	return runWorker(input,signal);
}

export async function formatSource(source:string, signal:AbortSignal) {
	const {result} = await runWorker({formatOnly:true,source}, signal);
	return result;
}

async function runWorker(input:WorkerInput, signal:AbortSignal) {
	signal.throwIfAborted();
	const worker = new Worker(new URL("./script.worker.ts", import.meta.url), {type:"module"});
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let stop: () => void = () => {};
	try {
		return await new Promise<{result:string; logs:string[]}>((resolve,reject) => {
			stop = () => reject(new Error("已停止"));
			signal.addEventListener("abort", stop, {once:true});
			timeout = setTimeout(() => reject(new Error("运行超时（15 秒）")), 15000);
			worker.onerror = event => reject(Error(event.message || "脚本工作线程异常退出"));
			worker.onmessage = ({data}: MessageEvent<ScriptOutcome>) => {
				if ("result" in data) resolve(data);
				else reject(Object.assign(Error(data.error), {line:data.line, logs:data.logs}));
			};
			worker.postMessage(input, "bytes" in input ? [input.bytes] : []);
		});
	} finally {
		clearTimeout(timeout);
		signal.removeEventListener("abort", stop);
		worker.terminate();
	}
}
