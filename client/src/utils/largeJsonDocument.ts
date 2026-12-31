import {pageChange,type PageChange} from "./largeJsonHistory.ts";
import {preserveLayout} from "./jsonLocalPatch.ts";
import {isLocalId,SourceChanged} from "./jsonLocal.ts";
import {delimiters, readPage, savePage} from "./largeJson.tsx";
import {formatLargeText, searchLargeText, validateLargeText} from "./jsonCompute.ts";
import {rememberChange} from "./jsonPageCache.ts";
import {MiB, type LargeJson} from "./jsonPages.ts";
import {InvalidDraft} from "./jsonAutosave.ts";

import {literal,pattern,type SearchOptions} from "./largeJsonSearch.ts";
import {scan} from "./runLargeJsonSearch.ts";

// CodeMirror stores immutable text trees. Materialize a continuous block only
// when needed for validation, persistence, search or remounting.
type Draft = string | (() => string);
function getText(draft:Draft) {
	return typeof draft === "string" ? draft : draft();
}

export type Match = {index:number; offset:number; length:number; protected?:boolean};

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
					const updated = await savePage(this.id,index,stored,before.revision);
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
	private async searchPage(index:number,query:string,options:SearchOptions) {
		let source:string | undefined;
		if (!options.regexp && this.open && !this.display.has(index) && !this.drafts.has(index) && !this.savedViews.has(index)
			&& !/[\s{}[\],:"]/.test(query)) {
			source = await readPage(this.id,this.meta,index);
			// No case folding is needed for uncased scripts such as Chinese.
			if (options.caseSensitive || !/\p{Cased}/u.test(query) ? await searchLargeText(source,query) === -1 :
				!pattern(query,{...options,wholeWord:false}).test(source)) return;
		}
		return this.inner(index,source);
	}

	// Match each start position exactly once. Delimiters and virtual commas are
	// searchable but never written into the adjacent member's draft.
	private async window(index:number,query:string,options:SearchOptions,visible?:string) {
		const {parts}=this.meta;
		const boundary=index<0 || index===parts;
		const line=this.space ? "\n" : "";
		const content=boundary ? (index<0 ? this.open : this.close) : visible ?? await this.searchPage(index,query,options);
		if(content===undefined) return;
		let text=content;
		if(this.open && index<parts) {
			if(index>=0 && index+1<parts) text+=",";
			text+=line;
		}
		const owned=text.length;
		// Arbitrary regexps have no finite overlap. Run them within each block.
		if(!options.regexp && (!this.open || /[\s{}[\],]/.test(query))) {
			let remaining=query.length-1+Number(options.wholeWord);
			for(let next=index+1;remaining>0 && next<=parts;next++) {
				const prefix=next===parts ? this.close :
					(await this.inner(next))+(this.open ? (next+1<parts?",":"")+line : "");
				text+=prefix.slice(0,remaining);
				remaining-=prefix.length;
			}
		}
		return {text,owned,contentLength:content.length};
	}

	async highlights(index:number,visible:string,query:string,options:SearchOptions) {
		const part=await this.window(index,query,options,visible);
		return part ? (await scan({...part,query,options,kind:"highlight"})).spans : [];
	}

	async count(query:string,progress:(index:number)=>void,options=literal) {
		let count=0;
		const extra=Number(!!this.open);
		for(let i=-extra;i<this.meta.parts+extra;i++) {
			if(i>=0 && i<this.meta.parts) progress(i);
			const part=await this.window(i,query,options);
			if(part) count+=(await scan({...part,query,options,kind:"count"})).count;
		}
		return count;
	}

	async find(query:string, previous:Match | undefined, progress:(index:number)=>void, backward=false, options=literal):Promise<Match | undefined> {
		if (!query) return;
		const {parts}=this.meta;
		const extra=Number(!!this.open);
		const size=parts+extra*2;
		const start=previous?.index ?? (backward ? parts-1+extra : -extra);
		for(let n=0;n<size+Number(!!previous);n++) {
			const index=(start+extra+(backward ? size-n : n))%size-extra;
			if(index>=0 && index<parts) progress(index);
			const part=await this.window(index,query,options);
			if(!part) continue;
			const initial=n===0 ? previous : undefined;
			const from=initial && !backward ? initial.offset+initial.length : 0;
			const end=initial && backward ? initial.offset : part.text.length;
			const hit=(await scan({...part,query,options,kind:backward?"last":"first",from,end})).spans[0];
			if(hit) return this.open && hit.offset+hit.length>part.contentLength ? {index,...hit,protected:true} : {index,...hit};
		}
	}

	async replace(query:string,replacement:string,match:Match | undefined,progress:(index:number)=>void,options=literal) {
		if (!this.open) throw new Error("当前文件只读，无法替换");
		if (!query) throw new Error("请输入查找文本");
		const version = this.editVersion;
		const pages = new Map<number,string>();
		const changes:PageChange[]=[];
		const first = match?.index ?? 0;
		const last = match?.index ?? this.meta.parts-1;
		const stale = "匹配内容已变化，请重新查找";
		if (match?.protected) throw new Error("跨段匹配包含结构分隔符，无法直接替换");
		if (!Number.isInteger(first) || first<0 || first>=this.meta.parts) throw new Error(stale);
		let count = 0;
		// Bound the entire staged batch before expanding any dense match set.
		let remaining = 64*MiB;
		for (let index=first;index<=last;index++) {
			progress(index);
			const part=await this.window(index,query,options);
			if(match && (!Number.isInteger(match.offset) || match.offset<0 || !part ||
				match.offset+match.length>part.contentLength)) throw new Error(stale);
			if(!part) continue;
			const draft=this.drafts.get(index);
			if(draft!==undefined) this.assertMembers(getText(draft));
			const {changed,count:hits}=await scan({...part,query,options,kind:"replace",match,
				from:match?.offset,replacement,budget:remaining-4});
			if(changed===undefined) continue;
			const page=this.wrap(changed);
			remaining -= page.length;
			this.assertMembers(page);
			const compact = await formatLargeText(page,0);
			if (new Blob([compact.slice(1,-1)]).size>8*MiB)
				throw new InvalidDraft("当前编辑范围压缩后超过 8 MiB，请减少内容");
			changes.push(pageChange(index,this.wrap(part.text.slice(0,part.contentLength)),page));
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
		return {count,pages,changes};
	}
}
