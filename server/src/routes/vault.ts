import {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import * as vaultService from "../utils/vaultService.js";
import {clearVaultSession, vaultBrowserCookie} from "../utils/vaultSession.js";
import type {IdleUnit} from "../utils/vaultService.js";

function wrap(err: unknown) {
	const e = err as {statusCode?: number; message?: string};
	return Result.error(e.statusCode || 500, e.message || "failed");
}

export async function vaultRoutes(fastify: FastifyInstance) {
	fastify.get("/status", async () => Result.ok(vaultService.getVaultStatus()));

	fastify.get("/redis-key-filter", async () => {
		return Result.ok(vaultService.getRedisKeyFilterPreference());
	});

	fastify.put("/redis-key-filter", async (request) => {
		try {
			const body = request.body as {locked?: unknown; value?: unknown};
			if (typeof body?.locked !== "boolean" || typeof body?.value !== "string") {
				return Result.error(400, "Redis 搜索偏好格式无效");
			}
			vaultService.setRedisKeyFilterPreference({locked: body.locked, value: body.value});
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.get("/redis-selected-dbs", async () => {
		return Result.ok(vaultService.getRedisSelectedDbPreferences());
	});

	fastify.put("/redis-selected-dbs", async (request) => {
		try {
			const body = request.body;
			if (!body || typeof body !== "object" || Array.isArray(body)) return Result.error(400, "Redis DB 偏好格式无效");
			vaultService.setRedisSelectedDbPreferences(body as Record<string, number>);
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/set-key", async (request, reply) => {
		try {
			const {key, confirmKey, idleTimeout, idleUnit, hint} = request.body as {
				key: string;
				confirmKey: string;
				idleTimeout: number;
				idleUnit: IdleUnit;
				hint?: string;
			};
			vaultService.setUserKey({key, confirmKey, idleTimeout, idleUnit, hint});
			reply.header("Set-Cookie", vaultBrowserCookie(request.protocol === "https"));
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/verify-key", async (request) => {
		try {
			const {key} = request.body as {key: string};
			vaultService.verifyUserKey(key);
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/unlock", async (request, reply) => {
		try {
			const {key, idleTimeout, idleUnit} = request.body as {
				key: string;
				idleTimeout: number;
				idleUnit: IdleUnit;
			};
			vaultService.unlockUserKey({key, idleTimeout, idleUnit});
			reply.header("Set-Cookie", vaultBrowserCookie(request.protocol === "https"));
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/modify-key", async (request, reply) => {
		try {
			const {oldKey, newKey, confirmNewKey, hint} = request.body as {
				oldKey: string;
				newKey: string;
				confirmNewKey: string;
				hint?: string;
			};
			vaultService.modifyUserKey({oldKey, newKey, confirmNewKey, hint});
			reply.header("Set-Cookie", vaultBrowserCookie(request.protocol === "https"));
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/reset-to-default", async (request, reply) => {
		try {
			const {oldKey} = request.body as {oldKey: string};
			vaultService.resetToDefaultKey({oldKey});
			reply.header("Set-Cookie", vaultBrowserCookie(request.protocol === "https"));
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/wipe-reset", async (request, reply) => {
		try {
			vaultService.wipeResetAfterFailures();
			reply.header("Set-Cookie", vaultBrowserCookie(request.protocol === "https"));
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/lock", async (request, reply) => {
		clearVaultSession();
		reply.header("Set-Cookie", vaultBrowserCookie(request.protocol === "https"));
		return Result.ok(null);
	});

	fastify.put("/ciphers/:id", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {plaintext} = request.body as {plaintext: string};
			vaultService.putCipherPlain(id, plaintext);
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.get("/ciphers/:id", async (request) => {
		try {
			const {id} = request.params as {id: string};
			return Result.ok({plaintext: vaultService.getCipherPlain(id)});
		} catch (e) {
			return wrap(e);
		}
	});
}
