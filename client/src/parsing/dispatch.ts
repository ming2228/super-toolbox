import type {JavaSourcePayload, JavaToDtsResponse} from "../http/codeConvert.ts";
import type {DatabaseSqlDiagnostic} from "../../../shared/databaseManager.ts";
import {isLocalRunnerService} from "../http/serviceContext.ts";

type Pending = {finish: (value: unknown, error?: Error) => void};
export const browserParsing = () => !isLocalRunnerService();

// One serial queue per grammar per document. Never send cancelled jobs to
// the worker and never let an older reply replace a newer editor version.
export function queue(create: () => Worker, idle: number) {
	let worker: Worker | undefined;
	let next = 0;
	let active = 0;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	const jobs = new Map<number, Pending & {payload: unknown}>();
	function stop() {
		clearTimeout(timeout);
		worker?.terminate();
		worker = undefined;
		active = 0;
	}
	function fail() {
		const job = jobs.get(active);
		stop();
		job?.finish(null, Error("本地解析失败，未上传内容"));
		pump();
	}
	function pump() {
		if (active) return;
		clearTimeout(timeout);
		const item = jobs.entries().next().value;
		if (!item) {
			if (worker) timeout = setTimeout(stop, idle);
			return;
		}
		active = item[0];
		try {
			if (!worker) {
				const current = worker = create();
				current.onerror = current.onmessageerror = () => { if (worker === current) fail(); };
				current.onmessage = ({data}) => {
					if (worker !== current || data.id !== active) return;
					if (data.error) return fail();
					jobs.get(active)?.finish(data.result);
					active = 0;
					pump();
				};
			}
			timeout = setTimeout(fail, 30_000);
			worker.postMessage({id: active, payload: item[1].payload});
		} catch {
			fail();
		}
	}
	return <T>(payload: unknown, signal?: AbortSignal) => new Promise<T>((resolve, reject) => {
		const id = ++next;
		const abort = () => {
			jobs.get(id)?.finish(null, new DOMException("已取消", "AbortError"));
			// An in-flight grammar download can serve the next edit. Drop its reply
			// instead of repeatedly restarting the download on a slow connection.
			pump();
		};
		if (signal?.aborted) return reject(signal.reason);
		jobs.set(id, {payload, finish(value, error) {
			jobs.delete(id);
			signal?.removeEventListener("abort", abort);
			if (error) reject(error);
			else resolve(value as T);
		}});
		signal?.addEventListener("abort", abort, {once: true});
		pump();
	});
}

const java = queue(() => new Worker(new URL("./java.worker.ts", import.meta.url), {type: "module"}), 120_000);
const mysql = queue(() => new Worker(new URL("./mysql.worker.ts", import.meta.url), {type: "module"}), 300_000);
export const preloadJava = () => java(null);
export const convertJava = (sources: JavaSourcePayload[], signal?: AbortSignal) => java<JavaToDtsResponse>(sources, signal);
export const diagnoseSql = (sql: string, signal: AbortSignal) => mysql<DatabaseSqlDiagnostic[]>(sql, signal);
