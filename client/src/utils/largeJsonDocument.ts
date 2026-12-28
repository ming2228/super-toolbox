import {delimiters, readPage, savePage} from "./largeJson.tsx";
import {formatLargeText, searchLargeText, validateLargeText} from "./jsonCompute.ts";
import {rememberChange} from "./jsonPageCache.ts";
import {MiB, type LargeJson} from "./jsonPages.ts";
import {InvalidDraft} from "./jsonAutosave.ts";

export type Match = {index:number; offset:number; length:number};

// All drafts include their page wrapper. The continuous view protects the
// document delimiters, while the paged editor can temporarily contain invalid JSON.
export class LargeJsonDocument {
	readonly id: string;
	readonly open: string;
	readonly close: string;
	meta: LargeJson;
	space = 2;
	private drafts = new Map<number,string>();
	private display = new Map<number,Promise<string>>();
	// A mounted editor keeps its original whitespace after saving. Search offsets
	// must use that exact presentation even after the formatted cache evicts it.
	private savedViews = new Map<number,Blob>();

	constructor(id:string, meta:LargeJson) {
		this.id = id;
		this.meta = meta;
		[this.open,this.close] = delimiters(meta);
	}

	get dirty() { return this.drafts.size > 0; }

	wrap(inner:string) {
		const line = this.space ? "\n" : "";
		return this.open + line + inner + line + this.close;
	}

	private async render(index:number) {
		const saved = this.savedViews.get(index);
		if (saved) return saved.text();
		const raw = await readPage(this.id,this.meta,index);
		if (!this.open) return raw;
		return formatLargeText(this.open + raw + this.close,this.space);
	}

	async page(index:number) {
		const draft = this.drafts.get(index);
		if (draft !== undefined) return draft;
		let text = this.display.get(index);
		if (!text) {
			text = this.render(index);
			this.display.set(index,text);
			// Keep only nearby formatted strings. Raw bytes are backed by Blobs.
			if (this.display.size > 6) this.display.delete(this.display.keys().next().value!);
			text.catch(() => { if (this.display.get(index) === text) this.display.delete(index); });
		}
		const loaded = await text;
		return this.drafts.get(index) ?? loaded;
	}

	async inner(index:number) {
		const text = await this.page(index);
		if (!this.open) return text;
		return text.slice(1,-1).replace(/^\n|\n$/g,"");
	}

	edit(index:number, text:string) {
		this.drafts.set(index,text);
	}

	setSpace(space:number) {
		this.space = space;
		this.display.clear();
		this.savedViews.clear();
	}

	async reformat(space:number) {
		const snapshot = [...this.drafts];
		const next = new Map<number,string>();
		for (const [index,text] of snapshot) {
			this.assertMembers(text);
			next.set(index,await formatLargeText(text,space));
		}
		if (snapshot.length !== this.drafts.size || snapshot.some(([i,text]) => this.drafts.get(i) !== text))
			throw new Error("内容已变化，请重新格式化");
		this.drafts = next;
		this.setSpace(space);
	}

	private assertMembers(text:string) {
		const trimmed = text.trim();
		if (!trimmed.startsWith(this.open) || !trimmed.endsWith(this.close))
			throw new Error("请保留当前页的外层括号");
		if (!trimmed.slice(1,-1).trim()) throw new Error("每块至少保留一个成员");
	}

	async writeChanges(onSaved:(meta:LargeJson)=>void) {
		// Validate the entire edit batch before writing any of it. Newer edits
		// belong to the next debounce window, even when the network is slow.
		const prepared = [];
		for (const [index,draft] of [...this.drafts]) {
			const text = draft.trim();
			let inner:string;
			try {
				this.assertMembers(text);
				inner = (await formatLargeText(text,0)).slice(1,-1);
			} catch (e) {
				throw new InvalidDraft("第 " + (index+1) + " 块：" + (e instanceof Error ? e.message : "格式错误"));
			}
			if (new Blob([inner]).size > MiB) throw new Error("第 " + (index+1) + " 块压缩后超过 1 MiB，请减少内容");
			prepared.push({index,draft,inner});
		}
		for (const {index,draft,inner} of prepared) {
			if (this.drafts.get(index) !== draft) continue;
			try {
				const before = this.meta;
				const original = await readPage(this.id,before,index);
				if (inner !== original && inner !== (await formatLargeText(this.open + original + this.close,0)).slice(1,-1)) {
					if (this.drafts.get(index) !== draft) continue;
					const updated = await savePage(this.id,index,inner,before.revision);
					rememberChange(before,updated,index,inner);
					this.meta = updated;
				}
				if (this.drafts.get(index) === draft) this.drafts.delete(index);
				this.savedViews.set(index,new Blob([draft]));
				this.display.delete(index);
				onSaved(this.meta);
			} catch (error) {
				throw new Error("第 " + (index+1) + " 块未保存：" + (error instanceof Error ? error.message : "保存失败"));
			}
		}
		return this.meta;
	}

	async check(index:number) {
		const draft = this.drafts.get(index);
		const text = draft ?? this.open + await readPage(this.id,this.meta,index) + this.close;
		this.assertMembers(text);
		await validateLargeText(text);
	}

	async find(query:string, previous:Match | undefined, progress:(index:number)=>void):Promise<Match | undefined> {
		const start = previous?.index ?? 0;
		for (let n=0;n<this.meta.parts + Number(!!previous);n++) {
			const index = (start+n) % this.meta.parts;
			progress(index);
			const text = await this.inner(index);
			const from = previous && !n ? previous.offset + previous.length : 0;
			const offset = await searchLargeText(text.slice(from),query);
			if (offset !== -1) return {index,offset:from+offset,length:query.length};
		}
	}
}
