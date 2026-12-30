import {preserveLayout} from "./jsonLocalPatch.ts";
import {isLocalId,SourceChanged} from "./jsonLocal.ts";
import {delimiters, readPage, savePage} from "./largeJson.tsx";
import {formatLargeText, searchLargeText, validateLargeText} from "./jsonCompute.ts";
import {rememberChange} from "./jsonPageCache.ts";
import {MiB, type LargeJson} from "./jsonPages.ts";
import {InvalidDraft} from "./jsonAutosave.ts";

// CodeMirror stores immutable text trees. Materialize a continuous block only
// when needed for validation, persistence, search or remounting.
type Draft = string | (() => string);
function getText(draft:Draft) {
	return typeof draft === "string" ? draft : draft();
}

export type Match = {index:number; offset:number; length:number};

// Join in batches so millions of adjacent matches do not retain millions
// of substrings. Check the output budget before allocating expanded text.
function replaceLiteral(text:string,query:string,replacement:string,at:number,single:boolean,limit:number) {
	const chunks:string[] = [];
	const pieces:string[] = [];
	let cursor = 0;
	let hits = 0;
	const tooLarge = "本次替换涉及的内容过大，请分批替换";
	while (at!==-1) {
		limit -= at-cursor+replacement.length;
		if (limit<0) throw new Error(tooLarge);
		pieces.push(text.slice(cursor,at),replacement);
		if (pieces.length>=4096) {
			chunks.push(pieces.join(""));
			pieces.length = 0;
		}
		hits++;
		cursor = at+query.length;
		if (single) break;
		at = text.indexOf(query,cursor);
	}
	if (text.length-cursor>limit) throw new Error(tooLarge);
	chunks.push(pieces.join(""),text.slice(cursor));
	return {changed:chunks.join(""),hits};
}

// Drafts retain the wrapper used to validate each range independently.
export class LargeJsonDocument {
	readonly id: string;
	readonly open: string;
	readonly close: string;
	meta: LargeJson;
	space = 2;
	private editVersion = 0;
	private drafts = new Map<number,Draft>();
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

	private async render(index:number, source?:string) {
		const saved = this.savedViews.get(index);
		if (saved) return saved.text();
		const raw = source ?? await readPage(this.id,this.meta,index);
		if (!this.open) return raw;
		return formatLargeText(this.open + raw + this.close,this.space);
	}

	async page(index:number, source?:string) {
		const draft = this.drafts.get(index);
		if (draft !== undefined) return getText(draft);
		let text = this.display.get(index);
		if (!text) {
			text = this.render(index,source);
			this.display.set(index,text);
			// Keep only nearby formatted strings. Raw bytes are backed by Blobs.
			if (this.display.size > 6) this.display.delete(this.display.keys().next().value!);
			text.catch(() => { if (this.display.get(index) === text) this.display.delete(index); });
		}
		const loaded = await text;
		return getText(this.drafts.get(index) ?? loaded);
	}

	// Only remove the two line breaks added by wrap(). With indentation
	// disabled, leading and trailing newlines belong to the user's text.
	members(page:string) {
		const inner = page.trim().slice(1,-1);
		return this.space ? inner.replace(/^\n|\n$/g,"") : inner;
	}

	// A draft can outlive its virtual row. Validate before the structured
	// editor gets a chance to auto-repair a malformed, offscreen edit.
	validDrafts() {
		for (const draft of this.drafts.values()) {
			const text = getText(draft);
			try {
				this.assertMembers(text);
				JSON.parse(text);
			} catch { return false; }
		}
		return true;
	}

	async inner(index:number, source?:string) {
		const text = await this.page(index,source);
		if (!this.open) return text;
		return this.members(text);
	}

	edit(index:number, text:Draft) {
		this.editVersion++;
		this.drafts.set(index,text);
	}

	async undoDraft(index:number) {
		const draft=this.drafts.get(index);
		if(draft===undefined) return;
		const saved=this.savedViews.get(index);
		const original=await (saved ? saved.text() : this.render(index));
		if(this.drafts.get(index)!==draft) return;
		this.drafts.delete(index);
		this.editVersion++;
		return {original, text:getText(draft)};
	}

	setSpace(space:number) {
		this.editVersion++;
		this.space = space;
		this.display.clear();
		this.savedViews.clear();
	}

	async reformat(space:number) {
		const snapshot = [...this.drafts];
		const next = new Map<number,Draft>();
		for (const [index,draft] of snapshot) {
			const text = getText(draft);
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
			throw new Error("请保留最外层括号");
		if (!trimmed.slice(1,-1).trim()) throw new Error("请至少保留一个成员");
	}

	async writeChanges(onSaved:(meta:LargeJson)=>void) {
		// Validate the entire edit batch before writing any of it. Newer edits
		// belong to the next debounce window, even when the network is slow.
		const prepared = [];
		for (const [index,draft] of [...this.drafts]) {
			const presentation = getText(draft);
			const text = presentation.trim();
			let inner:string;
			try {
				this.assertMembers(text);
				inner = (await formatLargeText(text,0)).slice(1,-1);
			} catch (e) {
				throw new InvalidDraft(e instanceof Error ? e.message : "格式错误",index);
			}
			if (new Blob([inner]).size > 8*MiB) throw new InvalidDraft("当前编辑范围压缩后超过 8 MiB，请减少内容",index);
			prepared.push({index,draft,inner,presentation});
		}
		for (const {index,draft,inner,presentation} of prepared) {
			if (this.drafts.get(index) !== draft) continue;
			try {
				const before = this.meta;
				const original = await readPage(this.id,before,index);
				const compact=(await formatLargeText(this.open + original + this.close,0)).slice(1,-1);
				if (inner !== original && inner !== compact) {
					if (this.drafts.get(index) !== draft) continue;
					const projected=isLocalId(this.id) ? preserveLayout(original,compact,inner) : inner;
					const stored=new Blob([projected]).size<=8*MiB ? projected : inner;
					const updated = await savePage(this.id,index,stored,before.revision,original);
					rememberChange(before,updated,index,stored);
					this.meta = updated;
				}
				if (this.drafts.get(index) === draft) this.drafts.delete(index);
				this.savedViews.set(index,new Blob([presentation]));
				this.display.delete(index);
				onSaved(this.meta);
			} catch (error) {
				if(error instanceof SourceChanged) throw error;
				throw new Error("修改未保存：" + (error instanceof Error ? error.message : "保存失败"));
			}
		}
		return this.meta;
	}

	async check(index:number) {
		const draft = this.drafts.get(index);
		const text = draft !== undefined ? getText(draft) : this.open + await readPage(this.id,this.meta,index) + this.close;
		this.assertMembers(text);
		await validateLargeText(text);
	}

	// Formatting can only change whitespace between tokens. A token fragment
	// missing from a cold page can be skipped without formatting that page.
	private async searchPage(index:number,query:string) {
		let source:string | undefined;
		if (this.open && !this.display.has(index) && !this.drafts.has(index) && !this.savedViews.has(index)
			&& !/[\s{}[\],:"]/.test(query)) {
			source = await readPage(this.id,this.meta,index);
			if (await searchLargeText(source,query) === -1) return;
		}
		return this.inner(index,source);
	}

	async find(query:string, previous:Match | undefined, progress:(index:number)=>void, backward=false):Promise<Match | undefined> {
		if (!query) return;
		const {parts} = this.meta;
		const start = previous?.index ?? (backward ? parts-1 : 0);
		for (let n=0;n<parts + Number(!!previous);n++) {
			const index = (start + (backward ? parts-n : n)) % parts;
			progress(index);
			let text = await this.searchPage(index,query);
			if (text === undefined) continue;
			// Raw fragments have no separator. Include just enough following
			// text to find any match starting in the current fragment.
			if (!this.open) {
				let remaining = query.length-1;
				for (let next=index+1;remaining>0 && next<parts;next++) {
					const prefix = (await this.inner(next)).slice(0,remaining);
					text += prefix;
					remaining -= prefix.length;
				}
			}
			const initial = n===0 ? previous : undefined;
			const end = initial ? initial.offset : text.length;
			const offset = backward
				? (end<query.length ? -1 : text.lastIndexOf(query,end-query.length))
				: text.indexOf(query,initial ? initial.offset+initial.length : 0);
			if (offset !== -1) return {index,offset,length:query.length};
		}
	}

	async replace(query:string,replacement:string,match:Match | undefined,progress:(index:number)=>void) {
		if (!this.open) throw new Error("当前文件只读，无法替换");
		if (!query) throw new Error("请输入查找文本");
		const version = this.editVersion;
		const pages = new Map<number,string>();
		const first = match?.index ?? 0;
		const last = match?.index ?? this.meta.parts-1;
		const stale = "匹配内容已变化，请重新查找";
		if (!Number.isInteger(first) || first<0 || first>=this.meta.parts) throw new Error(stale);
		let count = 0;
		// Bound the entire staged batch before expanding any dense match set.
		let remaining = 64*MiB;
		for (let index=first;index<=last;index++) {
			progress(index);
			const text = await this.searchPage(index,query);
			if (match && (match.length!==query.length || !Number.isInteger(match.offset) ||
				match.offset<0 || !text?.startsWith(query,match.offset))) throw new Error(stale);
			if (text === undefined) continue;
			const at = match?.offset ?? text.indexOf(query);
			if (at===-1 || replacement===query) continue;
			const draft = this.drafts.get(index);
			if (draft!==undefined) this.assertMembers(getText(draft));
			const {changed,hits} = replaceLiteral(text,query,replacement,at,!!match,remaining-4);
			const page = this.wrap(changed);
			remaining -= page.length;
			this.assertMembers(page);
			const compact = await formatLargeText(page,0);
			if (new Blob([compact.slice(1,-1)]).size>8*MiB)
				throw new InvalidDraft("当前编辑范围压缩后超过 8 MiB，请减少内容");
			pages.set(index,page);
			count += hits;
		}
		// Check cancellation again after the final asynchronous validation.
		progress(last);
		if (version!==this.editVersion) throw new Error(stale);
		if (pages.size) {
			const next = new Map(this.drafts);
			for (const [index,page] of pages) next.set(index,page);
			this.drafts = next;
			this.editVersion++;
		}
		return {count,pages};
	}
}
