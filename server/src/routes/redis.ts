import {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import * as configStore from "../utils/configStore.js";
import * as redisService from "../utils/redisService.js";
import type {RedisConnectionInput} from "../types/config.js";

function getUnlockToken(request: {headers: Record<string, unknown>}) {
	const h = request.headers["x-config-unlock-token"];
	return typeof h === "string" ? h : undefined;
}

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number};
	if (e.statusCode === 403) return Result.error(403, e.message);
	if (e.statusCode === 404) return Result.error(404, e.message);
	if (e.statusCode === 400) return Result.error(400, e.message);
	if (e.statusCode === 429) return Result.error(429, e.message);
	return Result.errorMsg(e.message || "操作失败");
}

export async function redisRoutes(fastify: FastifyInstance) {
	fastify.get("/config/status", async () => Result.ok(configStore.getConfigStatus()));

	fastify.post("/config/unlock", async (request) => {
		try {
			const {masterPassword} = request.body as {masterPassword: string};
			return Result.ok(configStore.unlockConfig(masterPassword, request.ip));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/config/lock", async () => {
		configStore.lockConfig();
		return Result.ok(null);
	});

	fastify.post("/config/master-password", async (request) => {
		try {
			const {masterPassword, confirmPassword} = request.body as {masterPassword: string; confirmPassword: string};
			return Result.ok(configStore.setMasterPassword(masterPassword, confirmPassword));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/config/master-password/remove", async (request) => {
		try {
			const {currentPassword} = request.body as {currentPassword: string};
			return Result.ok(configStore.removeMasterPassword(currentPassword));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/connections", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			return Result.ok(configStore.listRedisConnections());
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			return Result.ok(configStore.createRedisConnection(request.body as RedisConnectionInput));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/update", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			redisService.evictConnection(id);
			return Result.ok(configStore.updateRedisConnection(id, request.body as RedisConnectionInput));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/delete", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			configStore.deleteRedisConnection(id);
			redisService.evictConnection(id);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/test", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			await redisService.testConnection(id);
			return Result.ok({ok: true});
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/test", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			await redisService.testEphemeralConnection(request.body as RedisConnectionInput);
			return Result.ok({ok: true});
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/scan", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {pattern, cursor, count} = request.body as {pattern?: string; cursor?: string; count?: number};
			return Result.ok(await redisService.scanKeys(id, pattern, cursor, count));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/scan-tree", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const body = request.body as redisService.ScanTreeRequest;
			return Result.ok(await redisService.scanKeyTree(id, body));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/connections/:id/keys/detail", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key} = request.query as {key: string};
			return Result.ok(await redisService.getKeyDetail(id, key));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/connections/:id/keys/ttl", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key} = request.query as {key: string};
			return Result.ok(await redisService.getKeyTtl(id, key));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			await redisService.createKey(id, request.body as Parameters<typeof redisService.createKey>[1]);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/update", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			await redisService.updateKey(id, request.body as Parameters<typeof redisService.updateKey>[1]);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/ttl", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key, ttl} = request.body as {key: string; ttl: number};
			await redisService.updateKeyTtl(id, key, ttl);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/delete", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key} = request.body as {key: string};
			await redisService.deleteKey(id, key);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/delete-folder", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const body = request.body as redisService.DeleteFolderKeysRequest;
			return Result.ok(await redisService.deleteKeysByFolderPrefix(id, body));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/hash/field", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key, field, value} = request.body as {key: string; field: string; value: string};
			await redisService.upsertHashField(id, key, field, value);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/hash/field/delete", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key, field} = request.body as {key: string; field: string};
			await redisService.deleteHashField(id, key, field);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/list/item", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key, value, position} = request.body as {key: string; value: string; position?: "left" | "right"};
			await redisService.pushListItem(id, key, value, position);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/list/item/delete", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const body = request.body as {key: string; value?: string; index?: number};
			await redisService.deleteListItem(id, body.key, body);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/set/member", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key, member} = request.body as {key: string; member: string};
			await redisService.addSetMember(id, key, member);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/set/member/delete", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key, member} = request.body as {key: string; member: string};
			await redisService.deleteSetMember(id, key, member);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/zset/member", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key, member, score} = request.body as {key: string; member: string; score: number};
			await redisService.upsertZSetMember(id, key, member, score);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections/:id/keys/zset/member/delete", async (request) => {
		try {
			configStore.ensureAccess(getUnlockToken(request));
			const {id} = request.params as {id: string};
			const {key, member} = request.body as {key: string; member: string};
			await redisService.deleteZSetMember(id, key, member);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});
}
