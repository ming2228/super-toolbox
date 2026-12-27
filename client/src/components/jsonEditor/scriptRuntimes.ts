import {sha256} from "@noble/hashes/sha2.js";
import {bytesToHex} from "@noble/hashes/utils.js";

const runno = "https://raw.githubusercontent.com/taybenlor/runno/af05728f02d907210d28587b4c32a306e79e312e/langs/";
export const runtimes = {
	python: {version:"3.11.3", size:20538911, url:runno+"python-3.11.3.wasm", hash:"658cb6add2bbf8dfe84d67fb85430956d5a8b2b1d694d33432d654cdf048f813"},
	ruby: {version:"3.2.0", size:24496513, url:runno+"ruby-3.2.0.wasm", hash:"abe348fba157a756f86194be445c77c99e8ed64ca76495ea07ed984f09eb66ae"},
	php: {version:"8.2.0", size:13128903, url:runno+"php-cgi-8.2.0.wasm", hash:"68c96239a9b8095f21dd80af1714e5f270e4e08ef516821d90290da72d829a0e"}
};
export type OptionalLanguage = keyof typeof runtimes;
type Package = {hash:string; bytes:ArrayBuffer};

async function access<T>(mode: IDBTransactionMode, action: (store:IDBObjectStore) => IDBRequest<T>) {
	const db = await new Promise<IDBDatabase>((resolve,reject) => {
		const req = indexedDB.open("toolbox-json-runtimes", 1);
		req.onupgradeneeded = () => req.result.createObjectStore("packages");
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
	try {
		return await new Promise<T>((resolve,reject) => {
			const tx = db.transaction("packages", mode);
			const req = action(tx.objectStore("packages"));
			tx.oncomplete = () => resolve(req.result);
			tx.onabort = () => reject(tx.error ?? Error("缓存写入失败"));
		});
	} finally {db.close();}
}

export function cachedRuntime(language:OptionalLanguage):Promise<Package | undefined> {
	return access("readonly", store => store.get(language));
}

export function removeRuntime(language:OptionalLanguage) {
	return access("readwrite", store => store.delete(language));
}

function verify(language:OptionalLanguage, bytes:ArrayBuffer) {
	const {hash,size} = runtimes[language];
	if (bytes.byteLength !== size || bytesToHex(sha256(new Uint8Array(bytes))) !== hash)
		throw Error("运行环境完整性校验失败，请重新下载");
}

export async function runtimeBytes(language:OptionalLanguage) {
	const pkg = await cachedRuntime(language);
	if (!pkg) throw Error("请先下载运行环境");
	verify(language, pkg.bytes);
	return pkg.bytes;
}

export async function downloadRuntime(language:OptionalLanguage, signal:AbortSignal, progress:(n:number)=>void) {
	const {url,size,hash} = runtimes[language];
	const response = await fetch(url, {signal, credentials:"omit", referrerPolicy:"no-referrer", cache:"no-store"});
	if (!response.ok || !response.body) throw Error("下载失败 HTTP " + response.status);
	const reader = response.body.getReader();
	const buffer = new Uint8Array(size);
	let offset = 0;
	while (true) {
		const {done,value} = await reader.read();
		if (done) break;
		if (offset + value.length > size) {
			await reader.cancel();
			throw Error("下载文件超出预期大小");
		}
		buffer.set(value,offset);
		offset += value.length;
		progress(Math.floor(100 * offset / size));
	}
	if (offset !== size) throw Error("下载不完整，请重试");
	verify(language, buffer.buffer);
	signal.throwIfAborted();
	await access("readwrite", store => store.put({hash, bytes:buffer.buffer}, language));
}
