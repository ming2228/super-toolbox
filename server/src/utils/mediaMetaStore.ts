import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import {fileURLToPath} from "url";
import {md5File} from "./fileContentHash.js";
import {ensureSqliteDir, migrateSqliteFileIfNeeded} from "./sqlitePath.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface MediaItemRow {
	projectId: string;
	contentMd5: string;
	lastPath: string;
	size: number;
	mtimeMs: number;
	duration: number | null;
	position: number;
	positionUpdatedAt: string | null;
	hasCover: boolean;
	/** 当前封面所对应的播放进度（秒）；用于关闭时判断是否需要重抽 */
	coverPosition: number | null;
}

interface DbRow {
	project_id: string;
	content_md5: string;
	last_path: string;
	size: number;
	mtime_ms: number;
	duration: number | null;
	position: number;
	position_updated_at: string | null;
	has_cover: number;
	cover_position: number | null;
}

let db: Database.Database | null = null;

export function getLocalFilesDataDir(): string {
	const root = process.env.CONFIG_STORE_DIR || path.join(__dirname, "../../data");
	return path.join(root, "localFiles");
}

export function getCoverAbsPath(contentMd5: string): string {
	return path.join(getLocalFilesDataDir(), "covers", `${contentMd5}.jpg`);
}

function nowIso(): string {
	return new Date().toISOString();
}

function rowToMediaItem(row: DbRow): MediaItemRow {
	return {
		projectId: row.project_id,
		contentMd5: row.content_md5,
		lastPath: row.last_path,
		size: row.size,
		mtimeMs: row.mtime_ms,
		duration: row.duration,
		position: row.position,
		positionUpdatedAt: row.position_updated_at,
		hasCover: row.has_cover === 1,
		coverPosition: row.cover_position ?? null
	};
}

function syncHasCoverWithDisk(row: MediaItemRow): MediaItemRow {
	const coverExists = fs.existsSync(getCoverAbsPath(row.contentMd5));
	if (coverExists === row.hasCover) {
		return row;
	}
	const database = getDb();
	const updatedAt = nowIso();
	database
		.prepare(
			`UPDATE media_item SET has_cover = ?, updated_at = ? WHERE project_id = ? AND content_md5 = ?`
		)
		.run(coverExists ? 1 : 0, updatedAt, row.projectId, row.contentMd5);
	return {...row, hasCover: coverExists};
}

function getDb(): Database.Database {
	if (db) {
		return db;
	}
	const dir = ensureSqliteDir();
	const dbPath = path.join(dir, "media-meta.db");
	const legacyPath = path.join(getLocalFilesDataDir(), "media-meta.db");
	migrateSqliteFileIfNeeded(legacyPath, dbPath);
	db = new Database(dbPath);
	db.pragma("journal_mode = WAL");
	db.exec(`
		CREATE TABLE IF NOT EXISTS media_item (
			project_id TEXT NOT NULL,
			content_md5 TEXT NOT NULL,
			last_path TEXT NOT NULL,
			size INTEGER NOT NULL,
			mtime_ms INTEGER NOT NULL,
			duration REAL,
			position REAL NOT NULL DEFAULT 0,
			position_updated_at TEXT,
			has_cover INTEGER NOT NULL DEFAULT 0,
			cover_position REAL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (project_id, content_md5)
		);
		CREATE INDEX IF NOT EXISTS idx_media_path ON media_item(project_id, last_path);
		CREATE INDEX IF NOT EXISTS idx_media_recent ON media_item(project_id, position_updated_at DESC);
	`);
	const cols = db.prepare(`PRAGMA table_info(media_item)`).all() as {name: string}[];
	if (!cols.some((c) => c.name === "cover_position")) {
		db.exec(`ALTER TABLE media_item ADD COLUMN cover_position REAL`);
	}
	return db;
}

function selectByPath(projectId: string, lastPath: string): DbRow | undefined {
	return getDb()
		.prepare(`SELECT * FROM media_item WHERE project_id = ? AND last_path = ?`)
		.get(projectId, lastPath) as DbRow | undefined;
}

function selectByMd5(projectId: string, contentMd5: string): DbRow | undefined {
	return getDb()
		.prepare(`SELECT * FROM media_item WHERE project_id = ? AND content_md5 = ?`)
		.get(projectId, contentMd5) as DbRow | undefined;
}

/** Path-cache hit when size+mtime still match; skips content hashing. */
export function lookupMediaItemByPathCache(input: {
	projectId: string;
	lastPath: string;
	size: number;
	mtimeMs: number;
}): MediaItemRow | null {
	const cached = selectByPath(input.projectId, input.lastPath);
	if (!cached || cached.size !== input.size || cached.mtime_ms !== input.mtimeMs) {
		return null;
	}
	return syncHasCoverWithDisk(rowToMediaItem(cached));
}

export async function resolveMediaItem(input: {
	projectId: string;
	lastPath: string;
	absPath: string;
	size: number;
	mtimeMs: number;
}): Promise<MediaItemRow> {
	const cached = lookupMediaItemByPathCache(input);
	if (cached) {
		return cached;
	}

	const contentMd5 = await md5File(input.absPath);
	const database = getDb();
	const now = nowIso();
	database
		.prepare(
			`INSERT INTO media_item (
				project_id, content_md5, last_path, size, mtime_ms,
				duration, position, position_updated_at, has_cover, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, 0, ?, ?)
			ON CONFLICT(project_id, content_md5) DO UPDATE SET
				last_path = excluded.last_path,
				size = excluded.size,
				mtime_ms = excluded.mtime_ms,
				updated_at = excluded.updated_at`
		)
		.run(
			input.projectId,
			contentMd5,
			input.lastPath,
			input.size,
			input.mtimeMs,
			now,
			now
		);

	const row = selectByMd5(input.projectId, contentMd5)!;
	return syncHasCoverWithDisk(rowToMediaItem(row));
}

export function updateProgress(input: {
	projectId: string;
	contentMd5: string;
	lastPath: string;
	position: number;
	duration?: number | null;
}): MediaItemRow {
	const database = getDb();
	const now = nowIso();
	database
		.prepare(
			`INSERT INTO media_item (
				project_id, content_md5, last_path, size, mtime_ms,
				duration, position, position_updated_at, has_cover, created_at, updated_at
			) VALUES (?, ?, ?, 0, 0, ?, ?, ?, 0, ?, ?)
			ON CONFLICT(project_id, content_md5) DO UPDATE SET
				last_path = excluded.last_path,
				position = excluded.position,
				duration = COALESCE(excluded.duration, media_item.duration),
				position_updated_at = excluded.position_updated_at,
				updated_at = excluded.updated_at`
		)
		.run(
			input.projectId,
			input.contentMd5,
			input.lastPath,
			input.duration ?? null,
			input.position,
			now,
			now,
			now
		);

	const row = selectByMd5(input.projectId, input.contentMd5)!;
	return rowToMediaItem(row);
}

export function markHasCover(projectId: string, contentMd5: string, coverPosition?: number): void {
	const now = nowIso();
	if (typeof coverPosition === "number" && Number.isFinite(coverPosition)) {
		getDb()
			.prepare(
				`UPDATE media_item SET has_cover = 1, cover_position = ?, updated_at = ? WHERE project_id = ? AND content_md5 = ?`
			)
			.run(coverPosition, now, projectId, contentMd5);
		return;
	}
	getDb()
		.prepare(
			`UPDATE media_item SET has_cover = 1, updated_at = ? WHERE project_id = ? AND content_md5 = ?`
		)
		.run(now, projectId, contentMd5);
}

export function getMediaItem(projectId: string, contentMd5: string): MediaItemRow | null {
	const row = selectByMd5(projectId, contentMd5.toLowerCase());
	return row ? syncHasCoverWithDisk(rowToMediaItem(row)) : null;
}

/** 封面是否需要按新进度重抽（容差秒） */
export function shouldRefreshCover(
	row: MediaItemRow | null,
	position: number,
	toleranceSec = 0.5
): boolean {
	if (!row || !row.hasCover) return true;
	if (!fs.existsSync(getCoverAbsPath(row.contentMd5))) return true;
	const coverAt = row.coverPosition;
	if (coverAt == null || !Number.isFinite(coverAt)) return true;
	return Math.abs(coverAt - position) > toleranceSec;
}

export function batchByPaths(projectId: string, paths: string[]): MediaItemRow[] {
	if (paths.length === 0) {
		return [];
	}
	const placeholders = paths.map(() => "?").join(", ");
	const rows = getDb()
		.prepare(
			`SELECT * FROM media_item WHERE project_id = ? AND last_path IN (${placeholders})`
		)
		.all(projectId, ...paths) as DbRow[];
	return rows.map((row) => syncHasCoverWithDisk(rowToMediaItem(row)));
}

export function listRecent(projectId: string, limit: number): MediaItemRow[] {
	const rows = getDb()
		.prepare(
			`SELECT * FROM media_item
			 WHERE project_id = ? AND position_updated_at IS NOT NULL
			 ORDER BY position_updated_at DESC
			 LIMIT ?`
		)
		.all(projectId, limit) as DbRow[];
	return rows.map((row) => syncHasCoverWithDisk(rowToMediaItem(row)));
}

export function closeMediaMetaDb(): void {
	if (db) {
		db.close();
		db = null;
	}
}
