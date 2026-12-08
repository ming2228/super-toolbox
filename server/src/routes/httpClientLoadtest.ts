import type {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import {httpClientAccessFromRequest} from "../utils/httpClientNetworkAccess.js";
import {listPostOpChain, listPreOpChain} from "../utils/httpClientInherit.js";
import {
	getCurrentRun,
	requestStop,
	startLoadtest,
	stopActiveRunFor
} from "../utils/httpClientLoadtestEngine.js";
import {alignPreRun} from "../utils/httpClientLoadtestPreRun.js";
import {
	createLoadtest,
	deleteLoadtest,
	deleteReport,
	getLoadtest,
	getReport,
	listLoadtests,
	listReports,
	updateLoadtest,
	type HttpLoadtestPatch
} from "../utils/httpClientLoadtestStore.js";
import type {LoadtestLocalOp, LoadtestPreRunEntry} from "../utils/httpClientLoadtestTypes.js";

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number; vaultLocked?: boolean};
	if (e.statusCode === 403 && e.vaultLocked) return Result.vaultLockedError(e.message);
	if (e.statusCode) return Result.error(e.statusCode, e.message);
	return Result.errorMsg(e.message || "操作失败");
}

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function queryStr(value: unknown): string | undefined {
	if (typeof value === "string" && value) return value;
	return undefined;
}

export async function registerHttpClientLoadtestRoutes(fastify: FastifyInstance) {
	fastify.get("/loadtests", async () => {
		try {
			return Result.ok(listLoadtests());
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/loadtests", async (request) => {
		try {
			const {name} = (request.body ?? {}) as {name?: string};
			return Result.ok(createLoadtest(name !== undefined ? {name} : undefined));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/loadtests/run/current", async () => {
		try {
			return Result.ok(getCurrentRun());
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/loadtests/run/stop", async () => {
		try {
			requestStop();
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/loadtests/:id", async (request) => {
		try {
			return Result.ok(getLoadtest(request.params.id));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.patch<{Params: {id: string}}>("/loadtests/:id", async (request) => {
		try {
			return Result.ok(
				updateLoadtest(request.params.id, (request.body ?? {}) as HttpLoadtestPatch)
			);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.delete<{Params: {id: string}}>("/loadtests/:id", async (request) => {
		try {
			await stopActiveRunFor(request.params.id);
			deleteLoadtest(request.params.id);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/loadtests/:id/inherit-preview", async (request) => {
		try {
			const loadtest = getLoadtest(request.params.id);
			const q = (request.query ?? {}) as {
				requestId?: unknown;
				caseId?: unknown;
				stepId?: unknown;
			};
			const requestId = queryStr(q.requestId);
			if (!requestId) throw httpError(400, "缺少 requestId");
			const caseId = queryStr(q.caseId) ?? null;
			const stepId = queryStr(q.stepId);
			let previous: LoadtestPreRunEntry[] = [];
			let localOps: LoadtestLocalOp[] = [];
			let postPrevious: LoadtestPreRunEntry[] = [];
			let postLocal: LoadtestLocalOp[] = [];
			if (stepId) {
				const step = loadtest.steps.find((s) => s.id === stepId);
				if (!step) throw httpError(404, "步骤不存在");
				previous = step.preRun;
				localOps = step.preOps;
				postPrevious = step.postRun;
				postLocal = step.postOps;
			}
			const chain = listPreOpChain(requestId, caseId);
			const aligned = alignPreRun(chain, localOps, previous);
			const postChain = listPostOpChain(requestId, caseId);
			const postAligned = alignPreRun(postChain, postLocal, postPrevious);
			return Result.ok({chain, aligned, postChain, postAligned});
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post<{Params: {id: string}}>("/loadtests/:id/start", async (request) => {
		try {
			const {environmentId} = (request.body ?? {}) as {environmentId?: string | null};
			return Result.ok(
				await startLoadtest({
					loadtestId: request.params.id,
					environmentId: environmentId ?? null,
					networkAccess: httpClientAccessFromRequest(request)
				})
			);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/loadtests/:id/reports", async (request) => {
		try {
			return Result.ok(listReports(request.params.id));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string; reportId: string}}>(
		"/loadtests/:id/reports/:reportId",
		async (request) => {
			try {
				return Result.ok(getReport(request.params.id, request.params.reportId));
			} catch (e) {
				return handleError(e);
			}
		}
	);

	fastify.delete<{Params: {id: string; reportId: string}}>(
		"/loadtests/:id/reports/:reportId",
		async (request) => {
			try {
				deleteReport(request.params.id, request.params.reportId);
				return Result.ok(null);
			} catch (e) {
				return handleError(e);
			}
		}
	);
}
