import type {LocalChange} from "./jsonLocalPatch.ts";
import type {PageIndex} from "./jsonPages.ts";
import {userStorageKey} from "./userStorage.ts";

export type LocalMeta = {
	index?:PageIndex;
	changed?:number[];
	prefs:Record<string,unknown>;
	updatedAt:number;
	bytes:number;
	version:number;
};
export type LocalRow = {
	id:string;
	name:string;
	size:number;
	mtime:number;
	digest?:string;
	readOnly?:boolean;
	revision:number;
	meta:LocalMeta;
	handle?:FileSystemFileHandle;
};

async function transaction<T>(mode:IDBTransactionMode, run:(files:IDBObjectStore, parts:IDBObjectStore) => IDBRequest<T>) {
	const db = await new Promise<IDBDatabase>((resolve,reject) => {
		const request = indexedDB.open(userStorageKey("json-local-files"),1);
		request.onupgradeneeded = () => {
			request.result.createObjectStore("files",{keyPath:"id"});
			request.result.createObjectStore("parts");
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	try {
		return await new Promise<T>((resolve,reject) => {
			const tx = db.transaction(["files","parts"],mode);
			tx.onabort = () => reject(tx.error ?? new Error("无法保存本地文件"));
			const result = run(tx.objectStore("files"),tx.objectStore("parts"));
			tx.oncomplete = () => resolve(result.result);
		});
	} finally {
		db.close();
	}
}

export class LocalConflict extends Error {
	constructor() { super("其他窗口已修改本地记录，请重新加载"); }
}

export const listHandles = () => transaction<LocalRow[]>("readonly",files => files.getAll());
export const readChange = (id:string,part:number) =>
	transaction<LocalChange | undefined>("readonly",(_,parts) => parts.get([id,part]));

export async function verifyHandle({id,revision}:LocalRow) {
	const current = await transaction<LocalRow | undefined>("readonly",files => files.get(id));
	if (current?.revision !== revision) throw new LocalConflict();
}

// Keep the version check and mutation in one transaction across all tabs.
async function mutateHandle(row:LocalRow, apply:(files:IDBObjectStore,parts:IDBObjectStore)=>void) {
	const previous = await transaction<LocalRow | undefined>("readwrite",(files,parts) => {
		const read = files.get(row.id);
		read.onsuccess = () => {
			if ((read.result?.revision ?? 0) !== row.revision) return;
			try {
				apply(files,parts);
			} catch {
				// Synchronous cloning or quota errors must roll back metadata too.
				files.transaction.abort();
			}
		};
		return read;
	});
	if ((previous?.revision ?? 0) !== row.revision) throw new LocalConflict();
}

export function deleteHandle(row:LocalRow) {
	return mutateHandle(row,(files,parts) => {
		parts.delete(IDBKeyRange.bound([row.id,0],[row.id,Number.MAX_SAFE_INTEGER]));
		files.delete(row.id);
	});
}

export function saveHandle(row:LocalRow, clearChanges = false) {
	return mutateHandle(row,(files,parts) => {
		files.put({...row, revision:row.revision+1});
		if (clearChanges) parts.delete(IDBKeyRange.bound([row.id,0],[row.id,Number.MAX_SAFE_INTEGER]));
	});
}
