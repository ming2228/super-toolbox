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
