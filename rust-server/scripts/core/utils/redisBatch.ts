export const BATCH_MAX_TARGETS = 50;
export const BATCH_MAX_DELETES = 200;
export const BATCH_MAX_WRITES = 50;

export type RedisBatchWriteType = "string" | "hash" | "list" | "set" | "zset";

export type RedisBatchWrite = {
	key: string;
	type: RedisBatchWriteType;
	value: unknown;
	ttl?: number;
};

export type RedisBatchRequest = {
	targets: {connectionId: string; db: number}[];
	deletes: string[];
	writes: RedisBatchWrite[];
};

const WRITE_TYPES = new Set<RedisBatchWriteType>(["string", "hash", "list", "set", "zset"]);

function badRequest(message: string): never {
	throw Object.assign(new Error(message), {statusCode: 400});
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function validateWriteValue(type: RedisBatchWriteType, value: unknown): void {
	switch (type) {
		case "hash":
			if (!isPlainObject(value) || Object.keys(value).length < 1) {
				badRequest("Hash 不能为空");
			}
			break;
		case "list":
		case "set":
			if (!isStringArray(value) || value.length < 1) {
				badRequest("List/Set 不能为空");
			}
			break;
		case "zset": {
			if (!Array.isArray(value) || value.length < 1) {
				badRequest("ZSet 不能为空");
			}
			for (const item of value) {
				if (
					!isPlainObject(item) ||
					typeof item.member !== "string" ||
					typeof item.score !== "number" ||
					!Number.isFinite(item.score)
				) {
					badRequest("ZSet score 无效");
				}
			}
			break;
		}
		default:
			break;
	}
}

export function validateRedisBatchRequest(body: RedisBatchRequest): void {
	if (!Array.isArray(body?.targets) || body.targets.length === 0) {
		badRequest("至少选择一个目标");
	}
	if (body.targets.length > BATCH_MAX_TARGETS) {
		badRequest("目标最多 50 个");
	}
	for (const t of body.targets) {
		if (typeof t?.connectionId !== "string" || !t.connectionId.trim()) {
			badRequest("目标 connectionId 无效");
		}
		if (!Number.isInteger(t?.db) || t.db < 0) {
			badRequest("目标 db 无效");
		}
	}
	if (!Array.isArray(body.deletes) || !Array.isArray(body.writes)) {
		badRequest("请求格式无效");
	}
	if (body.deletes.length > BATCH_MAX_DELETES) {
		badRequest("删除 key 最多 200 个");
	}
	if (body.writes.length > BATCH_MAX_WRITES) {
		badRequest("写入最多 50 条");
	}
	if (body.deletes.length === 0 && body.writes.length === 0) {
		badRequest("删除与写入不能同时为空");
	}
	for (const key of body.deletes) {
		if (typeof key !== "string" || !key.trim()) {
			badRequest("删除列表存在空 key");
		}
	}
	const writeKeys = new Set<string>();
	const deleteKeys = new Set(body.deletes.map((k) => k.trim()));
	for (const w of body.writes) {
		if (typeof w?.key !== "string" || !w.key.trim()) {
			badRequest("写入列表存在空 key");
		}
		const trimmedKey = w.key.trim();
		if (!WRITE_TYPES.has(w.type)) {
			badRequest("写入 type 无效");
		}
		if (writeKeys.has(trimmedKey)) {
			badRequest("写入列表 key 重复");
		}
		writeKeys.add(trimmedKey);
		if (deleteKeys.has(trimmedKey)) {
			badRequest("不能同时删除并写入同一 key");
		}
		if (w.ttl !== undefined) {
			if (typeof w.ttl !== "number" || !Number.isFinite(w.ttl) || w.ttl < 0) {
				badRequest("TTL 无效");
			}
		}
		validateWriteValue(w.type, w.value);
	}
}

export function classifyWriteByType(
	expected: RedisBatchWriteType,
	actual: string
): "create" | "overwrite" | "mismatch" {
	if (actual === "none") return "create";
	if (actual === expected) return "overwrite";
	return "mismatch";
}

export type RedisBatchMismatch = {
	connectionId: string;
	db: number;
	key: string;
	expectedType: RedisBatchWriteType;
	actualType: string;
};

export type RedisBatchTargetResult = {
	connectionId: string;
	db: number;
	deleted: string[];
	written: string[];
	errors: {key: string; message: string}[];
};

export type RedisBatchResponse = {
	results: RedisBatchTargetResult[];
	mismatches: RedisBatchMismatch[];
};

export type BatchRedisClient = {
	type(key: string): Promise<string>;
	ttl(key: string): Promise<number>;
	del(...keys: string[]): Promise<number>;
	set(key: string, value: string, keepTtl?: string): Promise<unknown>;
	expire(key: string, sec: number): Promise<number>;
	hset(key: string, obj: Record<string, string>): Promise<number>;
	rpush(key: string, ...values: string[]): Promise<number>;
	sadd(key: string, ...members: string[]): Promise<number>;
	zadd(key: string, score: number, member: string): Promise<number>;
};

function errMsg(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

async function writeValue(client: BatchRedisClient, write: RedisBatchWrite): Promise<void> {
	const {key, type, value} = write;
	switch (type) {
		case "string":
			await client.set(key, String(value));
			break;
		case "hash":
			await client.hset(key, value as Record<string, string>);
			break;
		case "list":
			await client.rpush(key, ...(value as string[]));
			break;
		case "set":
			await client.sadd(key, ...(value as string[]));
			break;
		case "zset":
			for (const item of value as {member: string; score: number}[]) {
				await client.zadd(key, item.score, item.member);
			}
			break;
	}
}

async function applyCreateWrite(client: BatchRedisClient, write: RedisBatchWrite): Promise<void> {
	await writeValue(client, write);
	if (write.ttl != null) {
		await client.expire(write.key, write.ttl);
	}
}

async function applyOverwrite(client: BatchRedisClient, write: RedisBatchWrite): Promise<void> {
	if (write.ttl == null) {
		const prev = await client.ttl(write.key);
		if (write.type === "string") {
			await client.set(write.key, String(write.value), "KEEPTTL");
			return;
		}
		await client.del(write.key);
		await writeValue(client, write);
		if (prev > 0) await client.expire(write.key, prev);
		return;
	}
	if (write.type === "string") {
		await client.set(write.key, String(write.value));
		await client.expire(write.key, write.ttl);
		return;
	}
	await client.del(write.key);
	await writeValue(client, write);
	await client.expire(write.key, write.ttl);
}

export async function executeRedisBatch(
	getClient: (scope: string) => Promise<BatchRedisClient>,
	body: RedisBatchRequest
): Promise<RedisBatchResponse> {
	validateRedisBatchRequest(body);
	const results: RedisBatchTargetResult[] = [];
	const mismatches: RedisBatchMismatch[] = [];

	for (const {connectionId, db} of body.targets) {
		const deleted: string[] = [];
		const written: string[] = [];
		const errors: {key: string; message: string}[] = [];
		let client: BatchRedisClient;
		try {
			client = await getClient(`${connectionId}::db:${db}`);
		} catch (e) {
			results.push({
				connectionId,
				db,
				deleted: [],
				written: [],
				errors: [{key: "", message: errMsg(e)}]
			});
			continue;
		}

		for (const key of body.deletes) {
			try {
				await client.del(key);
				deleted.push(key);
			} catch (e) {
				errors.push({key, message: errMsg(e)});
			}
		}

		for (const write of body.writes) {
			try {
				const actualType = await client.type(write.key);
				const kind = classifyWriteByType(write.type, actualType);
				if (kind === "mismatch") {
					mismatches.push({
						connectionId,
						db,
						key: write.key,
						expectedType: write.type,
						actualType
					});
					continue;
				}
				if (kind === "create") {
					await applyCreateWrite(client, write);
				} else {
					await applyOverwrite(client, write);
				}
				written.push(write.key);
			} catch (e) {
				errors.push({key: write.key, message: errMsg(e)});
			}
		}

		results.push({connectionId, db, deleted, written, errors});
	}

	return {results, mismatches};
}

export async function forceRedisBatchWrites(
	getClient: (scope: string) => Promise<BatchRedisClient>,
	items: {connectionId: string; db: number; write: RedisBatchWrite}[]
): Promise<{results: {connectionId: string; db: number; key: string; ok: boolean; message?: string}[]}> {
	const results: {connectionId: string; db: number; key: string; ok: boolean; message?: string}[] = [];

	for (const {connectionId, db, write} of items) {
		const key = write?.key ?? "";
		try {
			validateRedisBatchRequest({
				targets: [{connectionId, db}],
				deletes: [],
				writes: [write]
			});
		} catch (e) {
			results.push({connectionId, db, key, ok: false, message: errMsg(e)});
			continue;
		}

		try {
			const client = await getClient(`${connectionId}::db:${db}`);
			await client.del(write.key);
			await applyCreateWrite(client, write);
			results.push({connectionId, db, key: write.key, ok: true});
		} catch (e) {
			results.push({connectionId, db, key: write.key, ok: false, message: errMsg(e)});
		}
	}

	return {results};
}
