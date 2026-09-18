import type {RedisBatchWrite} from "./redisBatchValidate.ts";

export type HashFieldDraft = {id: number; field: string; value: string};
export type ListItemDraft = {id: number; value: string};
export type ZSetItemDraft = {id: number; member: string; score: number};

export type RedisBatchWriteDrafts = {
	string: string;
	hash: HashFieldDraft[];
	list: ListItemDraft[];
	set: string[];
	zset: ZSetItemDraft[];
};

export type RedisBatchDraftAddResult<T> =
	| {ok: true; next: T}
	| {ok: false; message?: string};

export function emptyRedisBatchWriteDrafts(): RedisBatchWriteDrafts {
	return {string: "", hash: [], list: [], set: [], zset: []};
}

export function addHashFieldDraft(
	fields: HashFieldDraft[],
	field: string,
	value: string,
	nextId: number
): RedisBatchDraftAddResult<HashFieldDraft[]> {
	const trimmed = field.trim();
	if (!trimmed) return {ok: false, message: "field 不能为空"};
	if (fields.some((item) => item.field === trimmed)) return {ok: false, message: "field 已存在"};
	return {ok: true, next: [...fields, {id: nextId, field: trimmed, value}]};
}

export function addListItemDraft(
	items: ListItemDraft[],
	value: string,
	nextId: number
): RedisBatchDraftAddResult<ListItemDraft[]> {
	if (!value) return {ok: false};
	return {ok: true, next: [...items, {id: nextId, value}]};
}

export function addSetMemberDraft(
	members: string[],
	member: string
): RedisBatchDraftAddResult<string[]> {
	if (!member) return {ok: false};
	if (members.includes(member)) return {ok: false, message: "成员已存在"};
	return {ok: true, next: [...members, member]};
}

export function addZSetMemberDraft(
	items: ZSetItemDraft[],
	member: string,
	score: number | null,
	nextId: number
): RedisBatchDraftAddResult<ZSetItemDraft[]> {
	if (!member) return {ok: false};
	if (typeof score !== "number" || !Number.isFinite(score)) return {ok: false, message: "score 无效"};
	if (items.some((item) => item.member === member)) return {ok: false, message: "member 已存在"};
	return {ok: true, next: [...items, {id: nextId, member, score}]};
}

export type RedisBatchWriteCardInput = {
	id: number;
	key: string;
	type: RedisTool.KeyType;
	ttl?: number;
	drafts: RedisBatchWriteDrafts;
};

function isCurrentDraftEmpty(type: RedisTool.KeyType, drafts: RedisBatchWriteDrafts): boolean {
	switch (type) {
		case "string":
			return !drafts.string.trim();
		case "hash":
			return drafts.hash.length === 0;
		case "list":
			return drafts.list.length === 0;
		case "set":
			return drafts.set.length === 0;
		case "zset":
			return drafts.zset.length === 0;
	}
}

export function isBlankRedisBatchWriteCard(card: RedisBatchWriteCardInput): boolean {
	return !card.key.trim() && isCurrentDraftEmpty(card.type, card.drafts) && card.ttl === undefined;
}

export function omitBlankRedisBatchWriteCards(
	cards: RedisBatchWriteCardInput[]
): RedisBatchWriteCardInput[] {
	return cards.filter((item) => !isBlankRedisBatchWriteCard(item));
}

function keyedMessage(key: string, message: string): string {
	const trimmed = key.trim();
	return trimmed ? `${trimmed}：${message}` : message;
}

function assembleCardValue(
	card: RedisBatchWriteCardInput
): {ok: true; value: unknown} | {ok: false; message: string} {
	switch (card.type) {
		case "string":
			return {ok: true, value: card.drafts.string};
		case "hash": {
			const value: Record<string, string> = {};
			for (const field of card.drafts.hash) {
				if (Object.prototype.hasOwnProperty.call(value, field.field)) {
					return {ok: false, message: keyedMessage(card.key, "Hash field 重复")};
				}
				value[field.field] = field.value;
			}
			if (Object.keys(value).length === 0) {
				return {ok: false, message: keyedMessage(card.key, "Hash 不能为空")};
			}
			return {ok: true, value};
		}
		case "list": {
			const value = card.drafts.list.map((item) => item.value);
			if (value.length === 0) {
				return {ok: false, message: keyedMessage(card.key, "List/Set 不能为空")};
			}
			return {ok: true, value};
		}
		case "set": {
			if (card.drafts.set.length === 0) {
				return {ok: false, message: keyedMessage(card.key, "List/Set 不能为空")};
			}
			return {ok: true, value: card.drafts.set};
		}
		case "zset": {
			if (card.drafts.zset.length === 0) {
				return {ok: false, message: keyedMessage(card.key, "ZSet 不能为空")};
			}
			return {
				ok: true,
				value: card.drafts.zset.map((item) => ({member: item.member, score: item.score}))
			};
		}
	}
}

export function assembleRedisBatchWrites(
	cards: RedisBatchWriteCardInput[]
): {ok: true; writes: RedisBatchWrite[]} | {ok: false; message: string} {
	const writes: RedisBatchWrite[] = [];
	for (const card of omitBlankRedisBatchWriteCards(cards)) {
		const assembled = assembleCardValue(card);
		if (!assembled.ok) return assembled;
		const write: RedisBatchWrite = {key: card.key, type: card.type, value: assembled.value};
		if (card.ttl !== undefined) write.ttl = card.ttl;
		writes.push(write);
	}
	return {ok: true, writes};
}

export function countMismatchesForTarget(
	mismatches: RedisTool.RedisBatchMismatch[],
	connectionId: string,
	db: number
): number {
	return mismatches.filter((m) => m.connectionId === connectionId && m.db === db).length;
}

export function mergeRedisBatchDeletes(existing: string[], incoming: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const key of [...existing, ...incoming]) {
		if (!key || seen.has(key)) continue;
		seen.add(key);
		out.push(key);
	}
	return out;
}

/** 输入框里已填写但未回车确认的 key，执行时仍应算进删除列表。 */
export function commitRedisBatchDeleteDraft(deletes: string[], draft: string): string[] {
	const key = draft.trim();
	if (!key) return deletes;
	return mergeRedisBatchDeletes(deletes, [key]);
}

export function mapMismatchesToForceItems(
	mismatches: RedisTool.RedisBatchMismatch[],
	writes: RedisBatchWrite[]
): RedisTool.RedisBatchForceItem[] {
	return mismatches.flatMap((m) => {
		const write = writes.find((w) => w.key === m.key);
		if (!write) return [];
		return [{connectionId: m.connectionId, db: m.db, write}];
	});
}
