import Database from "better-sqlite3";
import path from "path";
import {fileURLToPath} from "url";
import {ensureSqliteDir, migrateSqliteFileIfNeeded} from "./sqlitePath.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export type DocumentDocType = "pdf" | "docx" | "doc";

export interface DocumentProgress {
	contentMd5: string;
	fileName: string;
	docType: DocumentDocType;
	pageNumber: number;
	numPages: number;
	zoom: number;
	/** HTML 文档滚动比例 0~1 */
	scrollRatio: number;
	updatedAt: string;
}

interface DbRow {
	content_md5: string;
	file_name: string;
	doc_type: string;
	page_number: number;
	num_pages: number;
	zoom: number;
	scroll_ratio: number;
	updated_at: string;
}

let db: Database.Database | null = null;

function legacyDocumentViewerDir(): string {
	const root = process.env.CONFIG_STORE_DIR || path.join(__dirname, "../../data");
	return path.join(root, "documentViewer");
}

function nowIso(): string {
	return new Date().toISOString();
}

function rowToProgress(row: DbRow): DocumentProgress {
	return {
		contentMd5: row.content_md5,
		fileName: row.file_name,
		docType: row.doc_type as DocumentDocType,
		pageNumber: row.page_number,
		numPages: row.num_pages,
		zoom: row.zoom,
		scrollRatio: row.scroll_ratio,
		updatedAt: row.updated_at
	};
}

function getDb(): Database.Database {
	if (db) return db;
	const dir = ensureSqliteDir();
	const dbPath = path.join(dir, "reading-progress.db");
	const legacyPath = path.join(legacyDocumentViewerDir(), "reading-progress.db");
	migrateSqliteFileIfNeeded(legacyPath, dbPath);
	db = new Database(dbPath);
	db.pragma("journal_mode = WAL");
	db.exec(`
		CREATE TABLE IF NOT EXISTS document_progress (
			content_md5 TEXT PRIMARY KEY,
			file_name TEXT NOT NULL,
			doc_type TEXT NOT NULL,
			page_number INTEGER NOT NULL DEFAULT 1,
			num_pages INTEGER NOT NULL DEFAULT 0,
			zoom REAL NOT NULL DEFAULT 1,
			scroll_ratio REAL NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_document_progress_updated
			ON document_progress(updated_at DESC);
	`);
	return db;
}

const MD5_RE = /^[a-f0-9]{32}$/;

export function isValidContentMd5(md5: string): boolean {
	return MD5_RE.test(md5);
}

export function getDocumentProgress(contentMd5: string): DocumentProgress | null {
	const row = getDb()
		.prepare(`SELECT * FROM document_progress WHERE content_md5 = ?`)
		.get(contentMd5.toLowerCase()) as DbRow | undefined;
	return row ? rowToProgress(row) : null;
}

export function upsertDocumentProgress(input: {
	contentMd5: string;
	fileName: string;
	docType: DocumentDocType;
	pageNumber?: number;
	numPages?: number;
	zoom?: number;
	scrollRatio?: number;
}): DocumentProgress {
	const contentMd5 = input.contentMd5.toLowerCase();
	const pageNumber = Math.max(1, Math.floor(input.pageNumber ?? 1));
	const numPages = Math.max(0, Math.floor(input.numPages ?? 0));
	const zoom = Math.min(4, Math.max(0.25, Number(input.zoom ?? 1) || 1));
	const scrollRatio = Math.min(1, Math.max(0, Number(input.scrollRatio ?? 0) || 0));
	const updatedAt = nowIso();

	getDb()
		.prepare(
			`INSERT INTO document_progress (
				content_md5, file_name, doc_type, page_number, num_pages, zoom, scroll_ratio, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(content_md5) DO UPDATE SET
				file_name = excluded.file_name,
				doc_type = excluded.doc_type,
				page_number = excluded.page_number,
				num_pages = excluded.num_pages,
				zoom = excluded.zoom,
				scroll_ratio = excluded.scroll_ratio,
				updated_at = excluded.updated_at`
		)
		.run(
			contentMd5,
			input.fileName,
			input.docType,
			pageNumber,
			numPages,
			zoom,
			scrollRatio,
			updatedAt
		);

	return getDocumentProgress(contentMd5)!;
}

export function closeDocumentProgressDb(): void {
	if (db) {
		db.close();
		db = null;
	}
}
