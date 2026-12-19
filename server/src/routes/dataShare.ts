import {hasRunningLoop} from "../utils/httpClientLoopEngine.js";
import {isRunning as hasLoadtest} from "../utils/httpClientLoadtestEngine.js";
import type {FastifyInstance, FastifyRequest} from "fastify";
import {Result} from "../entity/Result.js";
import {assertShareKey, openShareInner, sealShareInner} from "../utils/dataShareEnvelope.js";
import {buildShareInner} from "../utils/dataShareExport.js";
import {commitShareInner, previewShareInner} from "../utils/dataShareImport.js";
import type {ShareCategory, ShareDecision, ShareEnvelope, ShareInner} from "../utils/dataShareTypes.js";

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number; vaultLocked?: boolean};
	if (e.statusCode === 403 && e.vaultLocked) return Result.vaultLockedError(e.message);
	if (e.statusCode === 403) return Result.error(403, e.message);
	if (e.statusCode === 404) return Result.error(404, e.message);
	if (e.statusCode === 400) return Result.error(400, e.message);
	return Result.errorMsg(e.message || "操作失败");
}

type ShareOptions = {
	prefix?: string;
	// Runs inside the import transaction. Defer in-memory eviction until success.
	onOverwrite?: (request: FastifyRequest, kind: "mysql" | "redis", localId: string) => void;
};

export async function dataShareRoutes(fastify: FastifyInstance, options: ShareOptions = {}) {
	fastify.post("/export", async (request) => {
		try {
			const {categories, shareKey, confirmShareKey} = request.body as {
				categories: ShareCategory[];
				shareKey: string;
				confirmShareKey: string;
			};
			assertShareKey(shareKey, confirmShareKey);
			const inner = buildShareInner(categories ?? []);
			return Result.ok(sealShareInner(inner, shareKey));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/preview", async (request) => {
		try {
			const {envelope, shareKey} = request.body as {
				envelope: ShareEnvelope;
				shareKey: string;
			};
			const inner = openShareInner(envelope, shareKey) as ShareInner;
			return Result.ok({items: previewShareInner(inner)});
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/commit", async (request) => {
		try {
			const {envelope, shareKey, decisions} = request.body as {
				envelope: ShareEnvelope;
				shareKey: string;
				decisions: ShareDecision[];
			};
			const inner = openShareInner(envelope, shareKey) as ShareInner;
			if (inner.http && decisions.some(d => d.kind === "http" && d.action !== "skip") && (hasRunningLoop() || hasLoadtest())) {
				return Result.error(409, "请先停止 HTTP 客户端的循环和压测任务，再导入工作区");
			}
			commitShareInner(inner, decisions, (kind, id) => options.onOverwrite?.(request, kind, id));
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});
}
