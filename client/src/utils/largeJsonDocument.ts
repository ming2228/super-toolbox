import {pageChange,type PageChange} from "./largeJsonHistory.ts";
import {preserveLayout} from "./jsonLocalPatch.ts";
import {isLocalId,SourceChanged} from "./jsonLocal.ts";
import {delimiters, readPage, savePage} from "./largeJson.tsx";
import {formatLargeText, searchLargeText, validateLargeText} from "./jsonCompute.ts";
import {cachedRange,CloudRevisionConflict,rememberChange} from "./jsonPageCache.ts";
import {MiB, type LargeJson} from "./jsonPages.ts";
import {InvalidDraft} from "./jsonAutosave.ts";

import {literal,pattern,regexWidth,type SearchOptions} from "./largeJsonSearch.ts";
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
	private savedViews = new Map<number,{blob:Blob;layout:number}>();
	private layout=0;

	constructor(id:string, meta:LargeJson) {
		this.id = id;
		this.meta = meta;
		[this.open,this.close] = delimiters(meta);
	}

	get dirty() { return this.drafts.size > 0; }
	get version() { return this.editVersion; }

	// Keep the exact wrapped ranges, even if the user is still typing invalid JSON.
	draftBackup() {
		const parts:BlobPart[]=[JSON.stringify({id:this.id,revision:this.meta.revision}).slice(0,-1)+',"changes":['];
		for (const [index,draft] of this.drafts) {
			if(parts.length>1) parts.push(",");
			parts.push(new Blob([JSON.stringify({index,text:getText(draft)})]));
		}
		return new Blob([...parts,"]}"],{type:"application/json"});
	}

	async recoveryCopy() {
		const meta=this.meta, version=this.editVersion;
		const parts:BlobPart[]=[this.open];
		for(let i=0;i<meta.parts;i++) {
			if(i) parts.push(",");
			const draft=this.drafts.get(i);
			const saved=this.savedViews.get(i);
			if(draft!==undefined) {
				const text=getText(draft);
				this.assertMembers(text);
				parts.push(new Blob([(await formatLargeText(text,0)).slice(1,-1)]));
			} else if(saved) {
				// The confirmed view outlives the eight-entry raw page cache.
				// Both wrapper characters are ASCII, even for multibyte members.
				parts.push(saved.blob.slice(1,-1));
			} else {
				const range=cachedRange(meta,i);
				// Check that any backing File is still readable before download.
				// Missing ranges must pass the original revision check.
				if(range && await range.arrayBuffer().then(()=>true,()=>false)) parts.push(range);
				else parts.push(new Blob([await readPage(this.id,meta,i)]));
			}
			if(this.meta!==meta || version!==this.editVersion) throw Error("内容已变化，请重新导出");
		}
		return new Blob([...parts,this.close],{type:"application/json"});
	}

	wrap(inner:string) {
		const line = this.space ? "\n" : "";
		return this.open + line + inner + line + this.close;
	}

	private async render(index:number, source?:string) {
		const saved = this.savedViews.get(index);
		if (saved) return saved.layout===this.layout ? saved.blob.text() : formatLargeText(await saved.blob.text(),this.space);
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
		this.layout++;
		if(isLocalId(this.id)) this.savedViews.clear();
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
				this.savedViews.set(index,{blob:new Blob([presentation.trim()]),layout:this.layout});
				this.display.delete(index);
				onSaved(this.meta);
			} catch (error) {
				if(error instanceof SourceChanged || error instanceof CloudRevisionConflict) throw error;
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
		const width=this.overlapWidth(query,options);
		if(width) {
			// The following word character may occupy two UTF-16 code units.
			let remaining=width-1+(options.wholeWord || options.regexp ? 2 : 0);
			for(let next=index+1;remaining>0 && next<=parts;next++) {
				const prefix=next===parts ? this.close :
					(await this.inner(next))+(this.open ? (next+1<parts?",":"")+line : "");
				text+=prefix.slice(0,remaining);
				remaining-=prefix.length;
			}
		}
		// Raw bytes can split a word anywhere. Include the previous code
		// point for lookbehind, but keep every public offset block-relative.
		let prefix="";
		if(!this.open && index>0 && width && (options.wholeWord || options.regexp)) {
			const previous=await this.inner(index-1);
			prefix=previous.slice(/[\uDC00-\uDFFF]$/.test(previous)?-2:-1);
		}
		return {text,owned,contentLength:content.length,prefix};
	}

	private overlapWidth(query:string,options:SearchOptions) {
		if(options.regexp) return this.open ? undefined : regexWidth(query);
		return !this.open || /[\s{}[\],]/.test(query) ? query.length : undefined;
	}

	// A block may begin inside a match owned by an earlier block.
	private lastSearch?:SearchOptions & {query:string;version:number;starts:Map<number,number>};
	private searchStarts(query:string,options:SearchOptions) {
		// Raw UTF-8 ranges never split a code point. A single atom cannot
		// consume a prefix of the next range.
		if((this.overlapWidth(query,options)??0)<(options.regexp ? 3 : 2)) return;
		const cached=this.lastSearch;
		if(cached && cached.version===this.editVersion && cached.query===query && cached.wholeWord===options.wholeWord &&
			cached.regexp===options.regexp && cached.caseSensitive===options.caseSensitive) return cached.starts;
		const starts=new Map([[this.open ? -1 : 0,0]]);
		this.lastSearch={query,...options,version:this.editVersion,starts};
		return starts;
	}

	private async searchStart(index:number,query:string,options:SearchOptions,progress?:(index:number)=>void,preview=false) {
		const starts=this.searchStarts(query,options);
		if(!starts || starts.has(index)) return starts?.get(index)??0;
		// A reverse search or a new visible block can arrive before count().
		// Stop at the nearest boundary no match can straddle.
		const candidate=options.regexp ? undefined : pattern(query,{...options,wholeWord:false});
		const width=(this.overlapWidth(query,options)??1)-1;
		let first=index;
		while(first>(this.open ? -1 : 0) && !starts.has(first)) {
			// Repeated overlapping matches can depend on arbitrarily distant
			// input. Never guess their phase or scan the whole file while typing.
			if(preview && index-first>=2) return undefined;
			if(first>0) progress?.(first-1);
			const prev=(await this.window(first-1,query,options))!;
			if(prev.owned>=width) {
				if(candidate) {
					candidate.lastIndex=0;
					if(!candidate.test(prev.text.slice(prev.owned-width,prev.owned+width))) break;
				} else {
					// Include the preceding code point for ^, \b and whole words.
					const cut=Math.max(0,prev.owned-width-2);
					const text=prev.text.slice(cut);
					const owned=prev.owned-cut;
					const probe=await scan({text,owned,query,options,kind:"boundary",
						prefix:cut ? "" : prev.prefix,from:owned-width});
					if(!probe.count) break;
				}
			}
			first--;
		}
		let from=starts.get(first)??0;
		starts.set(first,from);
		for(let i=first;i<index;i++) {
			if(i>=0) progress?.(i);
			const part=(await this.window(i,query,options))!;
			from=(await scan({...part,query,options,kind:"count",from})).carry??0;
			starts.set(i+1,from);
		}
		return from;
	}

	async highlights(index:number,visible:string,query:string,options:SearchOptions,signal?:AbortSignal,onDeferred?:()=>void) {
		const part=await this.window(index,query,options,visible);
		if(!part) return [];
		const from=await this.searchStart(index,query,options,()=>signal?.throwIfAborted(),!this.open && !!onDeferred);
		signal?.throwIfAborted();
		if(from===undefined) {onDeferred?.();return [];}
		const hits=(await scan({...part,query,options,kind:"highlight",from})).spans;
		// A continuation is visible in this raw block even though the preceding
		// block owns the match for navigation and counting.
		if(!this.open && from>0) {
			if(hits.length===10000) hits.pop();
			hits.unshift({offset:0,length:Math.min(from,visible.length)});
		}
		return hits;
	}

	async count(query:string,progress:(index:number)=>void,options=literal) {
		let count=0;
		const extra=Number(!!this.open);
		const starts=this.searchStarts(query,options);
		for(let i=-extra;i<this.meta.parts+extra;i++) {
			if(i>=0 && i<this.meta.parts) progress(i);
			const part=await this.window(i,query,options);
			if(!part) continue;
			const result=await scan({...part,query,options,kind:"count",from:starts?.get(i)});
			count+=result.count;
			starts?.set(i+1,result.carry??0);
		}
		return count;
	}

	async find(query:string, previous:Match | undefined, progress:(index:number)=>void, backward=false, options=literal,resumeHit=false):Promise<Match | undefined> {
		if (!query) return;
		const {parts}=this.meta;
		const extra=Number(!!this.open);
		const size=parts+extra*2;
		const start=previous?.index ?? (backward ? parts-1+extra : -extra);
		let limit=previous?.offset??Infinity;
		let wrapped:Match|undefined;
		for(let n=0;n<size+Number(!!previous);n++) {
			const index=(start+extra+(backward ? size-n : n))%size-extra;
			if(index>=0 && index<parts) progress(index);
			const part=await this.window(index,query,options);
			if(!part) continue;
			const initial=n===0 ? previous : undefined;
			// Express the caret in each preceding block's coordinates, including
			// virtual separators. Once we wrap, all later hits are eligible.
			if(backward && n>0) limit=index<start ? limit+part.owned : Infinity;
			const cursor=initial && !backward ? initial.offset+initial.length : 0;
			// Only a confirmed hit can resume the pattern. A manual selection
			// can end inside an existing match just like an empty caret.
			const skipBefore=resumeHit ? 0 : cursor;
			const from=Math.max(await this.searchStart(index,query,options,progress)??0,resumeHit ? cursor : 0);
			if(from>part.owned) continue;
			const result=await scan({...part,query,options,kind:backward?"last":"first",from,
				end:backward ? limit : part.text.length,skipBefore});
			const locate=(hit:{offset:number;length:number})=>this.open && hit.offset+hit.length>part.contentLength
				? {index,...hit,protected:true} : {index,...hit};
			if(result.spans.length) return locate(result.spans[0]);
			if(result.crossing) wrapped=locate(result.crossing);
		}
		return wrapped;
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
				from:await this.searchStart(index,query,options,progress),replacement,budget:remaining-4});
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
