import type {LargeJson, PageIndex} from "./jsonPages.ts";
import {cachedPipelineSource} from "./jsonPipelineIndex.ts";

export class CloudRevisionConflict extends Error {
	constructor() { super("文件已变更，请重新打开"); }
}

type Cache = {
	source?: {blob: Blob; ranges: PageIndex["ranges"]; changed:Uint8Array};
	pages: Map<number, Blob>;
	loading: Map<number, Promise<string>>;
};

// Lifetime follows the account's document metadata. An import already has all the bytes.
const caches = new WeakMap<LargeJson, Cache>();

export function rememberSource(meta: LargeJson, blob: Blob, ranges: PageIndex["ranges"]) {
	caches.set(meta,{source:{blob:cachedPipelineSource(blob),ranges,changed:new Uint8Array(Math.ceil(ranges.length/8))},pages:new Map(),loading:new Map()});
}

export function transferCache(from: LargeJson, to: LargeJson) {
	const cache = caches.get(from);
	if (cache && from.revision === to.revision) caches.set(to,cache);
}

export function rememberChange(from: LargeJson, to: LargeJson, page: number, text: string) {
	const cache = caches.get(from);
	const pages = new Map(cache?.pages);
	// A changed page can leave the eight-entry cache. Never reload it from
	// the import Blob. Keep earlier revisions independent for in-flight reads.
	let source=cache?.source;
	if (source) {
		const changed=source.changed.slice();
		changed[page>>>3] |= 1<<(page&7);
		source={...source,changed};
	}
	pages.delete(page);
	if (pages.size >= 8) pages.delete(pages.keys().next().value!);
	pages.set(page,new Blob([text]));
	caches.set(to,{pages,source,loading:new Map()});
}

export function cachedRange(meta:LargeJson,page:number) {
	const cache=caches.get(meta);
	const saved=cache?.pages.get(page);
	if(saved) return saved;
	const source=cache?.source;
	if(source && !(source.changed[page>>>3] & (1<<(page&7))))
		return source.blob.slice(...source.ranges[page]);
}

export async function readCachedPage(meta: LargeJson, page: number,
	fetch: () => Promise<{revision:number; text:string}>) {
	let cache = caches.get(meta);
	if (!cache) {
		cache = {pages:new Map(),loading:new Map()};
		caches.set(meta,cache);
	}
	const active = cache.loading.get(page);
	if (active) return active;
	const load = async () => {
		const partBlob=cachedRange(meta,page);
		if (partBlob) {
			try {
				return new TextDecoder("utf-8",{ignoreBOM:true}).decode(await partBlob.arrayBuffer());
			} catch {
				// A File may disappear after the user moves it. Fall back to the persisted copy.
				cache.source = undefined;
			}
		}
		const part = await fetch();
		if (part.revision !== meta.revision) throw new CloudRevisionConflict();
		if (cache.pages.size >= 8) cache.pages.delete(cache.pages.keys().next().value!);
		cache.pages.set(page,new Blob([part.text]));
		return part.text;
	};
	const pending = load().finally(() => cache.loading.delete(page));
	cache.loading.set(page,pending);
	return pending;
}
