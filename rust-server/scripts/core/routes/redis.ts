import type {Router} from "../router.js";
import {Result} from "../entity/Result.js";
import * as redisAccountStore from "../utils/redisAccountStore.js";
import type {RedisAccountInput} from "../utils/redisAccountStore.js";
import * as redisService from "../utils/redisService.js";
import {requireVaultUnlocked} from "../utils/vaultService.js";

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number; vaultLocked?: boolean};
	if (e.statusCode === 403 && e.vaultLocked) return Result.vaultLockedError(e.message);
	if (e.statusCode === 403) return Result.error(403, e.message);
	if (e.statusCode === 404) return Result.error(404, e.message);
	if (e.statusCode === 400) return Result.error(400, e.message);
	if (e.statusCode === 429) return Result.error(429, e.message);
	return Result.errorMsg(e.message || "操作失败");
}

function vaultGate() {
	requireVaultUnlocked();
}

export async function redisRoutes(router: Router) {
	router.get("/config/status", async () =>
		Result.ok({connections: redisAccountStore.listRedisAccounts()})
	);

	router.get("/connections", async () => {
		try {
			return Result.ok(redisAccountStore.listRedisAccounts());
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections", async (request) => {
		try {
			vaultGate();
			return Result.ok(redisAccountStore.createRedisAccount(request.body as RedisAccountInput));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/update", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			redisService.evictConnection(id);
			return Result.ok(redisAccountStore.updateRedisAccount(id, request.body as RedisAccountInput));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/delete", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			redisAccountStore.deleteRedisAccount(id);
			redisService.evictConnection(id);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/test", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			await redisService.testConnection(id);
			return Result.ok({ok: true});
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/test", async (request) => {
		try {
			vaultGate();
			await redisService.testEphemeralConnection(request.body as RedisAccountInput);
			return Result.ok({ok: true});
		} catch (e) {
			return handleError(e);
		}
	});

	router.get("/connections/:id/overview", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			return Result.ok(await redisService.getOverview(id));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/scan", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {pattern, cursor, count} = request.body as {pattern?: string; cursor?: string; count?: number};
			return Result.ok(await redisService.scanKeys(id, pattern, cursor, count));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/scan-tree", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const body = request.body as redisService.ScanTreeRequest;
			return Result.ok(await redisService.scanKeyTree(id, body));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/memory", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {keys} = request.body as {keys: string[]};
			return Result.ok(await redisService.getKeysMemory(id, keys));
		} catch (e) {
			return handleError(e);
		}
	});

	router.get("/connections/:id/keys/detail", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key} = request.query as {key: string};
			return Result.ok(await redisService.getKeyDetail(id, key));
		} catch (e) {
			return handleError(e);
		}
	});

	router.get("/connections/:id/keys/ttl", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key} = request.query as {key: string};
			return Result.ok(await redisService.getKeyTtl(id, key));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			await redisService.createKey(id, request.body as Parameters<typeof redisService.createKey>[1]);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/update", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			await redisService.updateKey(id, request.body as Parameters<typeof redisService.updateKey>[1]);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/ttl", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key, ttl} = request.body as {key: string; ttl: number};
			await redisService.updateKeyTtl(id, key, ttl);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/delete", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key} = request.body as {key: string};
			await redisService.deleteKey(id, key);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/delete-task", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id:string};
			return Result.ok(await redisService.runDeleteTask(id, request.body as Parameters<typeof redisService.runDeleteTask>[1]));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/delete-folder", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const body = request.body as redisService.DeleteFolderKeysRequest;
			return Result.ok(await redisService.deleteKeysByFolderPrefix(id, body));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/hash/field", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key, field, value} = request.body as {key: string; field: string; value: string};
			await redisService.upsertHashField(id, key, field, value);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/hash/field/delete", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key, field} = request.body as {key: string; field: string};
			await redisService.deleteHashField(id, key, field);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/list/item", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key, value, position} = request.body as {key: string; value: string; position?: "left" | "right"};
			await redisService.pushListItem(id, key, value, position);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/list/item/delete", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const body = request.body as {key: string; value?: string; index?: number};
			await redisService.deleteListItem(id, body.key, body);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/set/member", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key, member} = request.body as {key: string; member: string};
			await redisService.addSetMember(id, key, member);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/set/member/delete", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key, member} = request.body as {key: string; member: string};
			await redisService.deleteSetMember(id, key, member);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/zset/member", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key, member, score} = request.body as {key: string; member: string; score: number};
			await redisService.upsertZSetMember(id, key, member, score);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/connections/:id/keys/zset/member/delete", async (request) => {
		try {
			vaultGate();
			const {id} = request.params as {id: string};
			const {key, member} = request.body as {key: string; member: string};
			await redisService.deleteZSetMember(id, key, member);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/batch", async (request) => {
		try {
			vaultGate();
			return Result.ok(await redisService.executeBatch(request.body as redisService.RedisBatchRequest));
		} catch (e) {
			return handleError(e);
		}
	});
	router.post("/batch/force", async (request) => {
		try {
			vaultGate();
			const {items} = request.body as {
				items: {connectionId: string; db: number; write: redisService.RedisBatchWrite}[];
			};
			return Result.ok(await redisService.forceBatch(items));
		} catch (e) {
			return handleError(e);
		}
	});
}
