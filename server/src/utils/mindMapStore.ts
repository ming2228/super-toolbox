import {createHash, randomUUID} from "node:crypto";
import {
	MIND_MAP_NAME_LIMIT, newMindMap, type MindMapDocument, type MindMapSummary, type MindMapTopic
} from "../../../shared/mindMap.js";
import {getVaultDb} from "./vaultDb.js";

type SummaryRow = {id: string; name: string; revision: number; updated_at: number};
type DocumentRow = SummaryRow & {topics_json: string};

function summary({id, name, revision, updated_at}: SummaryRow): MindMapSummary {
	return {id, name, revision, updatedAt: updated_at};
}

function document(row: DocumentRow): MindMapDocument {
	return {...summary(row), topics: JSON.parse(row.topics_json) as MindMapTopic[]};
}

function writeConflict(id: string): never {
	const exists = getVaultDb().prepare("SELECT 1 FROM mind_map WHERE id = ?").get(id);
	if (!exists) throw Object.assign(new Error("脑图不存在或已删除"), {statusCode: 404});
	throw Object.assign(new Error("脑图已在其他窗口更新，请重新打开，或将当前编辑另存为新脑图"), {statusCode: 409});
}

export function listMindMaps(): MindMapSummary[] {
	const rows = getVaultDb().prepare(
		"SELECT id, name, revision, updated_at FROM mind_map ORDER BY updated_at DESC, id"
	).all() as SummaryRow[];
	return rows.map(summary);
}

export function getMindMap(id: string): MindMapDocument {
	const row = getVaultDb().prepare("SELECT * FROM mind_map WHERE id = ?").get(id) as DocumentRow | undefined;
	if (!row) throw Object.assign(new Error("脑图不存在或已删除"), {statusCode: 404});
	return document(row);
}

export function createMindMap(name: string, topics = newMindMap()): MindMapDocument {
	const id = randomUUID();
	const updatedAt = Date.now();
	getVaultDb().prepare(
		"INSERT INTO mind_map (id, name, topics_json, revision, updated_at) VALUES (?, ?, ?, 1, ?)"
	).run(id, name, JSON.stringify(topics), updatedAt);
	return {id, name, topics, revision: 1, updatedAt};
}

export function migrateMindMap(topics: MindMapTopic[]): MindMapDocument {
	const json = JSON.stringify(topics);
	const id = `legacy-${createHash("sha256").update(json).digest("hex")}`;
	const root = topics.find(({parentId}) => parentId === null)!;
	const name = root.label === "中心主题" ? "原有脑图" : root.label.slice(0, MIND_MAP_NAME_LIMIT);
	getVaultDb().prepare(
		"INSERT INTO mind_map (id, name, topics_json, revision, updated_at) VALUES (?, ?, ?, 1, ?) ON CONFLICT(id) DO NOTHING"
	).run(id, name, json, Date.now());
	return getMindMap(id);
}

export function updateMindMap(
	id: string, {revision, name, topics}: {revision: number; name?: string; topics?: MindMapTopic[]}
): MindMapDocument {
	const row = getVaultDb().prepare(`
		UPDATE mind_map
		SET name = COALESCE(?, name), topics_json = COALESCE(?, topics_json),
		    revision = revision + 1, updated_at = ?
		WHERE id = ? AND revision = ?
		RETURNING *
	`).get(name ?? null, topics ? JSON.stringify(topics) : null, Date.now(), id, revision) as DocumentRow | undefined;
	if (!row) return writeConflict(id);
	return document(row);
}

export function deleteMindMap(id: string, revision: number): void {
	if (!getVaultDb().prepare("DELETE FROM mind_map WHERE id = ? AND revision = ?").run(id, revision).changes) {
		writeConflict(id);
	}
}
