import type {JsonEditorFile} from "./jsonFile.ts";

const DB_NAME = "node-tools-json-editor";
const DB_VERSION = 1;
const STORE_FILES = "files";
const STORE_META = "meta";
const META_ACTIVE_KEY = "activeFileId";

function openJsonEditorDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, DB_VERSION);
		request.onerror = () => reject(request.error ?? new Error("无法打开 IndexedDB"));
		request.onupgradeneeded = () => {
			const db = request.result;
			if (!db.objectStoreNames.contains(STORE_FILES)) {
				const files = db.createObjectStore(STORE_FILES, {keyPath: "id"});
				files.createIndex("updatedAt", "updatedAt", {unique: false});
			}
			if (!db.objectStoreNames.contains(STORE_META)) {
				db.createObjectStore(STORE_META, {keyPath: "key"});
			}
		};
		request.onsuccess = () => resolve(request.result);
	});
}

function txDone(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 事务失败"));
		tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务已中止"));
	});
}

function isQuotaError(err: unknown): boolean {
	return err instanceof DOMException && err.name === "QuotaExceededError";
}

export async function listFiles(): Promise<JsonEditorFile[]> {
	const db = await openJsonEditorDb();
	const tx = db.transaction(STORE_FILES, "readonly");
	const store = tx.objectStore(STORE_FILES);
	const req = store.getAll();
	const files = await new Promise<JsonEditorFile[]>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result as JsonEditorFile[]);
		req.onerror = () => reject(req.error);
	});
	await txDone(tx);
	db.close();
	return files.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function putFile(file: JsonEditorFile): Promise<void> {
	try {
		const db = await openJsonEditorDb();
		const tx = db.transaction(STORE_FILES, "readwrite");
		tx.objectStore(STORE_FILES).put(file);
		await txDone(tx);
		db.close();
	} catch (e) {
		if (isQuotaError(e)) {
			throw new Error("存储空间不足，请删除部分文件或导出后清理");
		}
		throw e;
	}
}

export async function deleteFile(id: string): Promise<void> {
	const db = await openJsonEditorDb();
	const tx = db.transaction(STORE_FILES, "readwrite");
	tx.objectStore(STORE_FILES).delete(id);
	await txDone(tx);
	db.close();
}

export async function getActiveFileId(): Promise<string | null> {
	const db = await openJsonEditorDb();
	const tx = db.transaction(STORE_META, "readonly");
	const req = tx.objectStore(STORE_META).get(META_ACTIVE_KEY);
	const row = await new Promise<{value: string | null} | undefined>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result as {value: string | null} | undefined);
		req.onerror = () => reject(req.error);
	});
	await txDone(tx);
	db.close();
	return row?.value ?? null;
}

export async function setActiveFileId(id: string | null): Promise<void> {
	const db = await openJsonEditorDb();
	const tx = db.transaction(STORE_META, "readwrite");
	tx.objectStore(STORE_META).put({key: META_ACTIVE_KEY, value: id});
	await txDone(tx);
	db.close();
}

export async function clearAll(): Promise<void> {
	const db = await openJsonEditorDb();
	const tx = db.transaction([STORE_FILES, STORE_META], "readwrite");
	tx.objectStore(STORE_FILES).clear();
	tx.objectStore(STORE_META).clear();
	await txDone(tx);
	db.close();
}

export async function loadEditorState(): Promise<{
	files: JsonEditorFile[];
	activeFileId: string | null;
}> {
	try {
		const [files, activeFileId] = await Promise.all([listFiles(), getActiveFileId()]);
		if (activeFileId && !files.some((f) => f.id === activeFileId)) {
			return {files, activeFileId: files[0]?.id ?? null};
		}
		return {files, activeFileId};
	} catch (e) {
		console.warn("loadEditorState failed", e);
		return {files: [], activeFileId: null};
	}
}
