import type {FastifyInstance, FastifyRequest} from "fastify";
import {Result} from "../entity/Result.js";
import {getLoopConfig, saveLoopConfig} from "../utils/httpClientLoopStore.js";
import {currentLoop, getLoopResult, getLoopResults, getLoopRun, startLoop, stopAllLoops, stopLoop} from "../utils/httpClientLoopEngine.js";
import type {LoopConfig} from "../../../shared/httpClientLoop.js";
import type {HttpSendInput} from "../utils/httpClientSend.js";
import {httpClientAccessFromRequest} from "../utils/httpClientNetworkAccess.js";

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number; vaultLocked?: boolean};
	if (e.statusCode === 403 && e.vaultLocked) return Result.vaultLockedError(e.message);
	return e.statusCode ? Result.error(e.statusCode, e.message) : Result.errorMsg(e.message || "循环执行失败");
}
function invalid(message: string): never { throw Object.assign(new Error(message), {statusCode: 400}); }

async function startPayload(request: FastifyRequest): Promise<{config: LoopConfig; files?: HttpSendInput["files"]}> {
	let payload: unknown = request.body;
	let files: HttpSendInput["files"];
	if (String(request.headers["content-type"] ?? "").includes("multipart/form-data")) {
		files = [];
		let raw = "";
		for await (const part of request.parts()) {
			if (part.type === "file") {
				if (!part.fieldname.startsWith("__file_")) invalid("未知文件字段");
				files.push({formItemId: part.fieldname.slice(7), filename: part.filename || "file", bytes: await part.toBuffer(), contentType: part.mimetype || "application/octet-stream"});
			} else if (part.fieldname === "payload") raw = String(part.value);
			else invalid("未知循环启动字段");
		}
		try { payload = JSON.parse(raw); } catch { invalid("缺少或无法解析循环配置"); }
	}
	if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).some((key) => key !== "config")) invalid("循环启动参数无效");
	const config = (payload as {config?: LoopConfig}).config;
	if (!config) invalid("缺少循环配置");
	return {config, files};
}

export async function registerHttpClientLoopRoutes(app: FastifyInstance) {
	app.get("/loop/config", async () => {
		try { return Result.ok(getLoopConfig()); } catch (err) { return handleError(err); }
	});
	app.put("/loop/config", async (request) => {
		try { return Result.ok(saveLoopConfig(request.body as LoopConfig)); } catch (err) { return handleError(err); }
	});
	app.post("/loop/start", async (request) => {
		try {
			const {config, files} = await startPayload(request);
			return Result.ok(startLoop(config, files, httpClientAccessFromRequest(request)));
		}
		catch (err) { return handleError(err); }
	});
	app.get<{Querystring: {requestId?: string; caseId?: string}}>("/loop/current", async (request) => {
		try { return Result.ok(currentLoop(request.query.requestId, request.query.caseId, false)); } catch (err) { return handleError(err); }
	});
	app.get<{Params: {id: string}}>("/loop/runs/:id", async (request) => {
		try { return Result.ok(getLoopRun(request.params.id, false)); } catch (err) { return handleError(err); }
	});
	app.post<{Params: {id: string}}>("/loop/runs/:id/stop", async (request) => {
		try { return Result.ok(stopLoop(request.params.id, false)); } catch (err) { return handleError(err); }
	});
	app.get<{Params: {id: string}; Querystring: {page?: string; pageSize?: string}}>("/loop/runs/:id/results", async (request) => {
		try {
			const page = request.query.page === undefined ? 1 : Number(request.query.page);
			const pageSize = request.query.pageSize === undefined ? 20 : Number(request.query.pageSize);
			return Result.ok(getLoopResults(request.params.id, page, pageSize));
		} catch (err) { return handleError(err); }
	});
	app.get<{Params: {id: string; iteration: string}}>("/loop/runs/:id/results/:iteration", async (request) => {
		try {
			const iteration = Number(request.params.iteration);
			if (!Number.isSafeInteger(iteration) || iteration < 1) invalid("执行轮次无效");
			return Result.ok(getLoopResult(request.params.id, iteration));
		} catch (err) { return handleError(err); }
	});
	app.addHook("onClose", async () => { await stopAllLoops(); });
}
