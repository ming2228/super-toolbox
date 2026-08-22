export type RedisConnectionScope = {
	connectionId: string;
	db?: number;
};

export function parseRedisConnectionScope(value: string): RedisConnectionScope {
	const match = /^(.*)::db:(\d+)$/.exec(value);
	if (!match) return {connectionId: value};
	const db = Number(match[2]);
	if (!Number.isSafeInteger(db) || db < 0) {
		throw Object.assign(new Error("DB 必须是非负整数"), {statusCode: 400});
	}
	return {connectionId: match[1], db};
}

export function getBaseRedisConnectionId(value: string): string {
	return parseRedisConnectionScope(value).connectionId;
}
