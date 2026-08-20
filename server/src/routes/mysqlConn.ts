import type {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import * as mysqlConnStore from "../utils/mysqlConnStore.js";

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number; vaultLocked?: boolean};
	if (e.statusCode === 403 && e.vaultLocked) return Result.vaultLockedError(e.message);
	if (e.statusCode === 403) return Result.error(403, e.message);
	if (e.statusCode === 404) return Result.error(404, e.message);
	if (e.statusCode === 400) return Result.error(400, e.message);
	return Result.errorMsg(e.message || "操作失败");
}

function isConnInput(v: unknown): v is {name: string; host: string; port: number; user: string; password: string} {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	return (
		typeof o.name === "string" &&
		typeof o.host === "string" &&
		typeof o.port === "number" &&
		typeof o.user === "string" &&
		typeof o.password === "string"
	);
}

function isPartialInput(v: unknown): v is Partial<{name: string; host: string; port: number; user: string; password: string}> {
	if (!v || typeof v !== "object") return false;
	return true;
}

export async function mysqlConnRoutes(fastify: FastifyInstance) {
	fastify.get("/list", async () => {
		try {
			return Result.ok(mysqlConnStore.listMysqlConns());
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/create", async (request) => {
		try {
			const body = request.body as {conn?: unknown};
			if (!isConnInput(body.conn)) return Result.error(400, "参数不完整");
			return Result.ok(mysqlConnStore.createMysqlConn(body.conn));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.put<{Params: {id: string}}>("/:id", async (request) => {
		try {
			const {id} = request.params;
			const body = request.body as {conn?: unknown};
			if (!isPartialInput(body.conn)) return Result.error(400, "参数不完整");
			return Result.ok(mysqlConnStore.updateMysqlConn(id, body.conn));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.delete<{Params: {id: string}}>("/:id", async (request) => {
		try {
			const {id} = request.params;
			mysqlConnStore.deleteMysqlConn(id);
			return Result.ok(true);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/:id/secrets", async (request) => {
		try {
			const {id} = request.params;
			return Result.ok(mysqlConnStore.getMysqlConnSecrets(id));
		} catch (e) {
			return handleError(e);
		}
	});
}
