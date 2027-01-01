import {editorSelection,queryForSelection} from "./selectionSearch.ts";
import {forwardRef, useLayoutEffect, useEffect, useImperativeHandle, useMemo, useRef, useState} from "react";
import {Alert, Button, Flex, Modal, Spin, message} from "antd";
import {CloudRevisionConflict} from "../../utils/jsonPageCache.ts";
import {saveDownload} from "../../utils/saveDownload.ts";
import {pattern,regexWidth,type SearchOptions} from "../../utils/largeJsonSearch.ts";
import "./LargeJsonSearch.css";
import JsonDocumentActions from "./JsonDocumentActions.tsx";
import {type LargeJson} from "../../utils/jsonPages.ts";
import {CloudUploadOutlined, SaveOutlined, CloseOutlined} from "@ant-design/icons";
import {useKeepAliveActive} from "../../layout/keepAliveActive.ts";
import {LargeJsonDocument, type Match} from "../../utils/largeJsonDocument.ts";
import ContinuousMenu from "./ContinuousMenu.tsx";
import {Mode,type JsonEditor,type OnRenderMenu} from "vanilla-jsoneditor-cn";
import {useJsonNumbering} from "./useJsonNumbering.ts";
import ContinuousJson from "./ContinuousJson.tsx";
import {pageChange,StalePageChange} from "../../utils/largeJsonHistory.ts";
import {historyFor,preparePageRestore,recordPages,reformatHistory,setHistory} from "../../utils/jsonPreferences.ts";
import {useJsonAutosave,type LocalSave} from "./useJsonAutosave.tsx";

export type LargeJsonHandle = {
	flush: () => Promise<LargeJson>;
	syncInput:()=>void;
	travel:(redo:boolean)=>Promise<void>;
};
type Props = {
	name:string;
	reloadCloud:(unchanged:()=>boolean)=>Promise<void>;
	onClearRoot?:()=>void;
	onReady?:()=>void;
	onPipeline:(stage:"filter"|"sort")=>void;
	id: string; meta: LargeJson;
	onChange: (dirty: boolean, updated?: LargeJson) => void;
	onExport: () => void;
	local?: LocalSave;
	uploading?: boolean;
	onUpload?: () => void;
	history: {canUndo:boolean;canRedo:boolean;travel:(redo:boolean)=>void};
	prefs: Record<string,unknown>;
	onPrefs: (patch:Record<string,unknown>) => void;
};

export default forwardRef<LargeJsonHandle, Props>(function LargeJsonPanel({
	id,meta,name,reloadCloud,onClearRoot,onReady,onPipeline,onChange,onExport,local,uploading,onUpload,prefs,onPrefs,history
},ref) {
	const [doc] = useState(() => {
		const model = new LargeJsonDocument(id,meta);
		const indent = prefs.indent;
		if (typeof indent === "number" && Number.isInteger(indent) && indent >= 0 && indent <= 10) model.space = indent;
		return model;
	});
	const readOnly = !doc.open;
	const numbering = useJsonNumbering(doc,!readOnly);
	useEffect(()=>{if(numbering.error) onReady?.();},[numbering.error,onReady]);
	const [foldState,setFoldState]=useState(()=>typeof prefs.expanded==="boolean" ? {expanded:prefs.expanded} : undefined);
	const active = useKeepAliveActive();
	const input = useRef<HTMLInputElement>(null);
	const workspace=useRef<HTMLDivElement>(null);
	const cursorRef=useRef<Match|undefined>(undefined);
	const [options,setOptions]=useState<SearchOptions>({caseSensitive:false,regexp:false,wholeWord:false});
	const [count,setCount]=useState<number>();
	const [searchOpen,setSearchOpen] = useState(false);
	const [replacement,setReplacement] = useState("");
	const [page,setPage] = useState(() => {
		const n = prefs.currentPage;
		return typeof n === "number" && Number.isInteger(n) ? Math.max(0,Math.min(n-1,meta.parts-1)) : 0;
	});
	const [mode,setMode] = useState(() => !readOnly && prefs.viewMode===Mode.tree ? Mode.tree :
		prefs.viewMode===Mode.table && meta.array ? Mode.table : Mode.text);
	const [patchers]=useState(()=>new Map<number,(text:string)=>void>());
	const [editors] = useState(()=>new Map<number,JsonEditor>());
	function syncInput() {
		for (const editor of editors.values()) editor.validate();
	}
	function changeMode(next:Mode) {
		if (next===mode || readOnly) return;
		syncInput();
		if (next!==Mode.text && !doc.validDrafts()) {
			message.warning("请先修正当前的 JSON 格式");
			return;
		}
		setPage(visiblePage.current);
		setFocus(undefined);
		setMode(next);
		onPrefs({viewMode:next});
	}
	const visiblePage = useRef(page);
	const [retry,setRetry] = useState(0);
	const [replacing,setReplacing] = useState(false);
	const [formatting,setFormatting] = useState(false);
	const [conflict,setConflict]=useState<"open"|"confirm"|"closed">();
	const [recovering,setRecovering]=useState(false);
	async function recover(action:"draft"|"copy"|"reload") {
		setRecovering(true);
		try {
			syncInput();
			const version=doc.version;
			if(action==="reload") {
				await reloadCloud(()=>{syncInput(); return version===doc.version;});
				return;
			}
			const blob=action==="draft" ? doc.draftBackup() : await doc.recoveryCopy();
			const suffix=action==="draft" ? "-修改片段.json" : "-本地副本.json";
			if(await saveDownload(blob,name.replace(/\.json$/i,"")+suffix)==="failed") throw Error("导出失败");
		} catch(error) {
			message.error(error instanceof CloudRevisionConflict ? "原版本不完整，请导出修改片段" :
				error instanceof Error ? error.message : "恢复失败");
		} finally { setRecovering(false); }
	}
	const {queue,status,saving,canSave,buffered} = useJsonAutosave(readOnly ? undefined : id,async () => {
		if(conflict) throw new CloudRevisionConflict();
		await doc.writeChanges(updated => {
			const current=historyFor(id);
			if(current.steps.length && current.version!==String(updated.revision))
				setHistory(id,{...current,version:String(updated.revision)});
			onChange(doc.dirty,updated);
		}).catch(error=>{
			if(error instanceof CloudRevisionConflict) setConflict("open");
			throw error;
		});
	},syncInput,local,()=>{
		if(conflict) {
			setConflict("open");
			throw new CloudRevisionConflict();
		}
	});
	const [indent,setIndent] = useState(doc.space);
	const [query,setQuery] = useState("");
	const [focus,setFocus] = useState<Match & {seq:number}>();
	const expression = options.regexp ? query : query.replace(/\\([nrt\\])/g,(_,key:string)=>key==="n"?"\n":key==="r"?"\r":key==="t"?"\t":"\\");
	const invalid=useMemo(()=>{
		try { pattern(expression,options); }
		catch { return "正则表达式无效"; }
	},[expression,options]);
	const [deferred,setDeferred]=useState(false);
	// An explicit count populates the exact offsets even for a long chain
	// of overlapping matches. Refresh mounted blocks once it completes.
	const counted=count!==undefined;
	const highlights=useMemo(()=>!searchOpen || !expression || invalid ? undefined :
		(index:number,text:string,signal?:AbortSignal)=>doc.highlights(index,text,expression,options,signal,
			counted ? undefined : ()=>setDeferred(true)),[doc,expression,invalid,options,searchOpen,counted]);
	const [progress,setProgress] = useState("");
	const operation = useRef(0);
	useEffect(() => () => { ++operation.current; },[]);
	function cancel() {
		operation.current++;
		setProgress("");
	}
	function invalidate() {
		cancel();
		setDeferred(false);
		setCount(undefined);
		setFocus(undefined);
	}
	function closeSearch() {
		cancel();
		setDeferred(false);
		setFocus(undefined);
		setSearchOpen(false);
	}
	function selectSearch() {
		input.current?.focus();
		input.current?.select();
	}
	const [searchRequest,setSearchRequest]=useState(0);
	useLayoutEffect(()=>{if(searchOpen) selectSearch();},[searchOpen,searchRequest]);
	function openSearch() {
		if(replacing) return;
		const root=workspace.current?.querySelector<HTMLElement>(".continuous-json");
		const selected=root && queryForSelection(editorSelection(root),options.regexp);
		if(selected) {
			invalidate();
			setQuery(selected);
		}
		setSearchRequest(n=>n+1);
		setSearchOpen(true);
	}
	useEffect(()=>{
		if (!active) return;
		const key=(event:KeyboardEvent)=>{
			if (event.isComposing || document.querySelector(".ant-modal-wrap:not([style*='display: none'])")) return;
			const mod=event.ctrlKey || event.metaKey;
			const letter=event.key.toLowerCase();
			if(searchOpen && ((mod && letter==="g") || event.key==="F3")) {
				event.preventDefault();
				event.stopPropagation();
				void run(event.shiftKey ? "previous" : "next");
			} else if (mod && (letter==="f" || letter==="h" || letter==="g")) {
				event.preventDefault();
				event.stopPropagation();
				openSearch();
			} else if (searchOpen && event.key==="Escape") {
				event.preventDefault();
				event.stopPropagation();
				closeSearch();
			}
		};
		window.addEventListener("keydown",key,true);
		return ()=>window.removeEventListener("keydown",key,true);
	});

	function refreshMatches() {
		setCount(undefined);
		// Re-run the same search for all mounted blocks. An edit can also
		// change the end of a match starting on the previous block.
		if (highlights) setOptions(current=>({...current}));
	}
	function edit(index:number,text:string,previous:string) {
		recordPages(id,[pageChange(index,previous,text)],doc.meta.revision);
		refreshMatches();
		const dirty = doc.dirty;
		doc.edit(index,text);
		numbering.update([[index,text]]);
		queue.edit(doc.meta.bytes);
		if (focus) setFocus(undefined);
		if (progress) { ++operation.current; setProgress(""); }
		if (!dirty) onChange(true);
	}
	async function flush() {
		cancel();
		await queue.flush();
		return doc.meta;
	}
	const pending=useRef(Promise.resolve());
	const layoutVersion=useRef(0);
	async function restore(redo:boolean) {
		const history=historyFor(id);
		const step=history.steps[history.position-(redo?0:1)];
		if(!step?.pages) return;
		if(history.version!==String(doc.meta.revision)) {
			setHistory(id);
			throw Error("文档版本已变化，无法恢复此操作");
		}
		const layout=layoutVersion.current;
		const pages=await preparePageRestore(id,history,redo,doc.meta.parts,index=>doc.page(index));
		// A save may advance the revision while the Blob is being decoded.
		// A concurrent edit, on the other hand, must never be overwritten.
		const live=historyFor(id);
		if(layoutVersion.current!==layout || live.steps!==history.steps || live.position!==history.position || live.version!==String(doc.meta.revision))
			throw Error("文档有新修改，请重新执行撤销或重做");
		invalidate();
		refreshMatches();
		cursorRef.current=undefined;
		for(const [index,text] of pages) doc.edit(index,text);
		numbering.update(pages);
		setHistory(id,{...live,position:live.position+(redo?1:-1)});
		queue.edit(doc.meta.bytes);
		onChange(true);
		if(mode!==Mode.text && !doc.validDrafts()) {
			setMode(Mode.text);
			setPage(step.part);
			return;
		}
		for(const [index,text] of pages)
			patchers.get(index)?.(mode===Mode.text ? doc.members(text) : text);
	}
	useImperativeHandle(ref, () => ({
		flush,syncInput,
		travel(redo) {
			const next=pending.current.then(()=>restore(redo));
			pending.current=next.catch(()=>{});
			return next;
		}
	}));

	async function reformat(space:number) {
		if (saving || formatting) return;
		syncInput();
		setFormatting(true);
		try {
			const history=historyFor(id);
			// A reopened file can have normalized whitespace and stale offsets.
			// Never let stale undo metadata block formatting the actual document.
			const rebased=history.steps.some(step=>step.pages)
				? await reformatHistory(history,space,index=>doc.page(index)).catch(error=>{
					if(error instanceof StalePageChange) return null;
					throw error;
				}) : undefined;
			const unchanged=()=>{
				const live=historyFor(id);
				return live.steps===history.steps && live.position===history.position;
			};
			if(rebased!==undefined && !unchanged()) throw Error("文档有新修改，请重新格式化");
			await doc.reformat(space);
			if(rebased!==undefined && unchanged()) {
				if(rebased) setHistory(id,{...rebased,version:historyFor(id).version});
				else {
					setHistory(id);
					message.warning("原排版已变化，已清除不兼容的撤销记录");
				}
			}
			layoutVersion.current++;
			numbering.resetLayout();
			if (doc.dirty) queue.edit(doc.meta.bytes);
			setCount(undefined);
			cursorRef.current=undefined;
			setIndent(space);
			onPrefs({indent:space});
			setFocus(undefined);
			setPage(visiblePage.current);
			setRetry(v=>v+1);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "格式化失败");
		} finally { setFormatting(false); }
	}
	type Action = "count" | "validate" | "next" | "previous" | "replace" | "all";
	async function run(action:Action) {
		if (disabled || (action!=="validate" && (!expression || invalid))) return;
		syncInput();
		const seq = ++operation.current;
		const replacing = action==="replace" || action==="all";
		const label = action==="validate" ? "校验" : replacing ? "替换" : "查找";
		let visited=0;
		const report = () => {
			if (operation.current!==seq) throw new Error("已取消");
			setProgress(label+" "+Math.min(100,Math.round(100*++visited/meta.parts))+"%");
		};
		try {
			if (action==="validate") {
				for (let index=0;index<meta.parts;index++) {
					report();
					await doc.check(index);
				}
				if (seq===operation.current) message.success("全文校验通过");
				return;
			}
			if(action==="count") {
				const total=await doc.count(expression,report,options);
				if(seq===operation.current) {setDeferred(false);setCount(total);}
				return;
			}
			if (replacing) {
				if (readOnly || (action==="replace" && !focus)) return;
				setReplacing(true);
				const {count,pages,changes}=await doc.replace(expression,replacement,action==="all" ? undefined : focus,report,options);
				if (!count) {
					if (seq===operation.current) message.info("没有需要替换的内容");
					return;
				}
				setCount(undefined);
				cursorRef.current=undefined;
				recordPages(id,changes,doc.meta.revision);
				numbering.update(pages);
				queue.edit(doc.meta.bytes);
				onChange(true);
				setPage(focus && focus.index>=0 && focus.index<meta.parts ? focus.index : visiblePage.current);
				setFocus(undefined);
				setRetry(n=>n+1);
				message.success("已替换 "+count+" 处");
				return;
			}
			const match = await doc.find(expression,focus??cursorRef.current,report,action==="previous",options,!!focus);
			if (seq!==operation.current) return;
			if (!match) {setCount(0);message.info("未找到匹配文本"); return;}
			if (mode!==Mode.text) changeMode(Mode.text);
			setFocus({...match,seq});
		} catch (e) {
			if (seq===operation.current) message.error(e instanceof Error ? e.message : label+"失败");
		} finally {
			if (replacing) setReplacing(false);
			if (seq===operation.current) setProgress("");
		}
	}
	function fold(expanded:boolean) {
		setFoldState({expanded});
		onPrefs({expanded});
	}
	const disabled = !!progress || replacing || saving || formatting || uploading || (!readOnly && !numbering.positions);
	const cannotFind=disabled||!expression||!!invalid;
	const protectedMatch=!focus || !!focus.protected || focus.index<0 || focus.index>=meta.parts;
	const renderMenu:OnRenderMenu=(items)=>items.map(item=>{
		if(item.type!=="button") return item;
		if(item.className?.includes("jse-group-button")) {
			const value=item.text==="文本视图"?Mode.text:item.text==="树形视图"?Mode.tree:Mode.table;
			return {...item,disabled:!!progress||formatting||(readOnly && value!==Mode.text)||(value===Mode.table&&!meta.array),
				onClick:()=>changeMode(value)};
		}
		switch(item.className) {
			case "jse-expand-all":
			case "jse-collapse-all":
				return {...item,disabled:readOnly||disabled,onClick:()=>fold(item.className==="jse-expand-all")};
			case "jse-format":
			case "jse-compact":
				return {...item,disabled:readOnly||disabled,onClick:()=>void reformat(item.className==="jse-compact"?0:indent||2)};
			case "jse-sort":
				return {...item,title:"脚本排序",disabled,onClick:()=>onPipeline("sort")};
			case "jse-transform":
				return {...item,title:"脚本转换与过滤",disabled,onClick:()=>onPipeline("filter")};
			case "jse-search":
				return {...item,title:"全文查找",disabled:false,onClick:searchOpen?closeSearch:openSearch};
			case "jse-contextmenu":
				return {...item,disabled:readOnly||disabled,onClick:event=>{
					const workspace=(event.currentTarget as HTMLElement).closest(".large-json-workspace");
					workspace?.querySelector<HTMLButtonElement>('.continuous-json [data-active="true"] .jse-contextmenu')?.click();
				}};
			case "jse-undo":
			case "jse-redo": {
				const redo=item.className==="jse-redo";
				return {...item,title:redo?"重做":"撤销",disabled:disabled && !saving || (redo ? buffered || !history.canRedo : !buffered && !history.canUndo),
					onClick:()=>{
						// A disabled last-step button loses focus and would swallow the next shortcut.
						workspace.current?.closest<HTMLElement>(".json-editor-page")?.focus({preventScroll:true});
						history.travel(redo);
					}};
			}
			default:
				// Selection-specific commands cannot operate on the empty menu host.
				return {...item,disabled:true};
		}
	});
	return <div ref={workspace} className="large-json-workspace json-editor-panel">
			<Modal open={active && (conflict==="open" || conflict==="confirm")} title="云端文件已变更"
				closable={!recovering} onCancel={()=>{if(!recovering) setConflict("closed");}}
				footer={<Flex wrap gap={8} justify="end">
					<Button disabled={recovering} onClick={()=>setConflict("closed")}>保留草稿</Button>
					{conflict==="confirm" ?
						<Button danger loading={recovering} onClick={()=>void recover("reload")}>确认放弃并重新打开</Button> :
						<>
							<Button disabled={recovering} onClick={()=>void recover("copy")}>导出完整副本</Button>
							<Button disabled={recovering} onClick={()=>void recover("draft")}>导出修改片段</Button>
							<Button danger disabled={recovering} onClick={()=>setConflict("confirm")}>放弃草稿</Button>
						</>}
				</Flex>}>
				{conflict==="confirm" ? "重新打开云端最新版本会丢弃未保存的本地修改。请确认已备份。" :
					"已暂停保存。完整副本需要原版本的所有分段。若原版本不完整，可导出包含分段编号和草稿文本的修改片段。"}
			</Modal>
			<ContinuousMenu mode={mode} render={renderMenu}>
				{readOnly && <span title="当前文件无法按完整成员切分">只读</span>}
				<JsonDocumentActions large mode="json" status={!readOnly && status}
					validate={readOnly||disabled ? undefined : ()=>void run("validate")}
					indent={indent} setIndent={setIndent} format={readOnly||disabled ? undefined : ()=>void reformat(indent)}
					exportFile={progress||formatting||uploading ? undefined : conflict ? ()=>setConflict("open") : onExport}
					saveActions={<>
						{conflict && <Button onClick={()=>setConflict("open")}>处理冲突</Button>}
						{local && onUpload && <Button icon={<CloudUploadOutlined/>} loading={uploading} disabled={disabled}
							title="上传云端" aria-label="上传云端" onClick={onUpload}/>}
						{(local?.save || (!local && !readOnly)) && <Button title="保存" aria-label="保存" icon={<SaveOutlined/>}
							loading={saving} disabled={disabled||!canSave}
							onClick={local?.save ?? (()=>void flush().catch(()=>{}))}/>}
					</>}/>
				{progress && <Button size="small" onClick={cancel}>取消{progress}</Button>}
			</ContinuousMenu>
			{searchOpen && <div className="continuous-search" role="search">
				<div className="search-line">
					<input type="text" ref={input} placeholder="查找内容" aria-label="查找内容" value={query}
						title="可用 \n 匹配换行" disabled={replacing}
						onChange={e=>{invalidate();setQuery(e.target.value);}}
						onKeyDown={e=>{if(e.key==="Enter" && !e.nativeEvent.isComposing) void run(e.shiftKey ? "previous" : "next");}}/>
					<button disabled={cannotFind} onClick={()=>void run("next")}>下一个</button>
					<button disabled={cannotFind} onClick={()=>void run("previous")}>上一个</button>
					<button disabled={cannotFind} title="统计全文，在每个可见分块高亮前 10,000 处" onClick={()=>void run("count")}>全部</button>
					{(["caseSensitive","regexp","wholeWord"] as const).map(key=>
						<label key={key}><input type="checkbox" checked={options[key]} disabled={replacing}
							onChange={e=>{invalidate();setOptions({...options,[key]:e.target.checked});}}/>
							{{caseSensitive:"区分大小写",regexp:"正则表达式",wholeWord:"全词匹配"}[key]}</label>)}
					{invalid ? <span role="alert">{invalid}</span> : count!==undefined && <output>共 {count.toLocaleString()} 处</output>}
					{deferred && !counted && <span>部分匹配跨越多段，点击“全部”完成高亮</span>}
					{readOnly && options.regexp && expression && !invalid && <span>
						{regexWidth(expression)===undefined ? "此正则仅在分段内匹配" : "支持跨段匹配"}
					</span>}
				</div>
				{!readOnly && <div className="search-line">
					<input type="text" placeholder="替换为" aria-label="替换为" value={replacement} disabled={!!progress}
						onChange={e=>setReplacement(e.target.value)}
						onKeyDown={e=>{if(e.key==="Enter" && !e.nativeEvent.isComposing && !protectedMatch) void run("replace");}}/>
					<button disabled={protectedMatch || cannotFind} onClick={()=>void run("replace")}>替换</button>
					<button disabled={cannotFind} onClick={()=>void run("all")}>全部替换</button>
					{focus?.protected ? <span>跨段分隔符受保护</span> : options.regexp && <span>仅匹配段内非空文本，替换支持 $1 等捕获组</span>}
				</div>}
				<button className="search-close" aria-label="关闭查找" onClick={closeSearch}><CloseOutlined/></button>
			</div>}
			{numbering.error ? <Alert type="error" title={numbering.error} action={<Button onClick={numbering.retry}>重试</Button>}/> :
				!readOnly && !numbering.positions ? <Spin/> :
				<ContinuousJson onClearRoot={onClearRoot} cursorRef={cursorRef} highlights={highlights} onReady={onReady} foldState={foldState} locked={formatting || replacing} positions={numbering.positions} key={retry+"-"+mode} parts={meta.parts} array={meta.array} mode={mode}
					editors={editors} onBuffered={queue.bufferInput} onCell={queue.holdCell} indent={doc.space} onMode={changeMode}
					load={index=>mode===Mode.text ? doc.inner(index) : doc.page(index)}
					initialPage={page} onVisible={index=>{visiblePage.current=index;}}
					patchers={patchers} onEdit={(index,text,old)=>edit(index,mode===Mode.text ? doc.wrap(text) : text,mode===Mode.text ? doc.wrap(old) : old)} focus={focus}/>}
	</div>;
});
