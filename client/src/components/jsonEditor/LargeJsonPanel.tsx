import {forwardRef, useEffect, useImperativeHandle, useRef, useState} from "react";
import {Alert, Button, Input, type InputRef, Spin, message} from "antd";
import JsonDocumentActions from "./JsonDocumentActions.tsx";
import {type LargeJson} from "../../utils/jsonPages.ts";
import {CloudUploadOutlined, SaveOutlined, CloseOutlined} from "@ant-design/icons";
import {useKeepAliveActive} from "../../layout/keepAliveActive.ts";
import {LargeJsonDocument, type Match} from "../../utils/largeJsonDocument.ts";
import ContinuousMenu from "./ContinuousMenu.tsx";
import {Mode,type JsonEditor,type OnRenderMenu} from "vanilla-jsoneditor-cn";
import {useJsonNumbering} from "./useJsonNumbering.ts";
import ContinuousJson from "./ContinuousJson.tsx";
import {recordDraftRedo} from "../../utils/jsonPreferences.ts";
import {useJsonAutosave,type LocalSave} from "./useJsonAutosave.tsx";

export type LargeJsonHandle = {
	flush: () => Promise<LargeJson>;
	undoDraft: (part:number)=>Promise<void>;
	redoDraft: (part:number,text:string)=>void;
};
type Props = {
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
	id,meta,onReady,onPipeline,onChange,onExport,local,uploading,onUpload,prefs,onPrefs,history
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
	const input = useRef<InputRef>(null);
	const [searchOpen,setSearchOpen] = useState(false);
	const [replacement,setReplacement] = useState("");
	const [page,setPage] = useState(() => {
		const n = prefs.currentPage;
		return typeof n === "number" && Number.isInteger(n) ? Math.max(0,Math.min(n-1,meta.parts-1)) : 0;
	});
	const [mode,setMode] = useState(() => !readOnly && prefs.viewMode===Mode.tree ? Mode.tree :
		prefs.viewMode===Mode.table && meta.array ? Mode.table : Mode.text);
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
	const {queue,status,saving,canSave} = useJsonAutosave(readOnly ? undefined : id,async () => {
		await doc.writeChanges(updated => onChange(doc.dirty,updated));
	},syncInput,local);
	const [indent,setIndent] = useState(doc.space);
	const [query,setQuery] = useState("");
	const [focus,setFocus] = useState<Match & {seq:number}>();
	const [progress,setProgress] = useState("");
	const operation = useRef(0);
	useEffect(() => () => { ++operation.current; },[]);
	function cancel() {
		operation.current++;
		setProgress("");
	}
	function closeSearch() {
		cancel();
		setFocus(undefined);
		setSearchOpen(false);
	}
	function openSearch() {
		setSearchOpen(true);
		requestAnimationFrame(()=>input.current?.focus({cursor:"all"}));
	}
	useEffect(()=>{
		if (!active) return;
		const key=(event:KeyboardEvent)=>{
			if (event.isComposing || document.querySelector(".ant-modal-wrap:not([style*='display: none'])")) return;
			const mod=event.ctrlKey || event.metaKey;
			const letter=event.key.toLowerCase();
			if (mod && (letter==="f" || letter==="h" || letter==="g")) {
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
	},[active,searchOpen]);

	function edit(index:number,text:string) {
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
	function showDraft(part:number) {
		setMode(Mode.text);
		setPage(part);
		setFocus(undefined);
		setRetry(n=>n+1);
	}
	useImperativeHandle(ref, () => ({
		flush,
		async undoDraft(part) {
			const change=await doc.undoDraft(part);
			if(!change) return;
			recordDraftRedo(id,part,change.text,doc.meta.revision);
			queue.reset();
			if(doc.dirty) queue.edit(doc.meta.bytes);
			onChange(doc.dirty);
			numbering.update([[part,change.original]]);
			showDraft(part);
		},
		redoDraft(part,text) {
			edit(part,text);
			showDraft(part);
		}
	}));

	async function reformat(space:number) {
		if (saving || formatting) return;
		syncInput();
		setFormatting(true);
		try {
			await doc.reformat(space);
			numbering.resetLayout();
			if (doc.dirty) queue.edit(doc.meta.bytes);
			setIndent(space);
			onPrefs({indent:space});
			setFocus(undefined);
			setPage(visiblePage.current);
			setRetry(v=>v+1);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "格式化失败");
		} finally { setFormatting(false); }
	}
	type Action = "validate" | "next" | "previous" | "replace" | "all";
	async function run(action:Action) {
		if (disabled || (action!=="validate" && !query)) return;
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
			if (replacing) {
				if (readOnly || (action==="replace" && !focus)) return;
				setReplacing(true);
				const {count,pages}=await doc.replace(query,replacement,action==="all" ? undefined : focus,report);
				if (!count) {
					if (seq===operation.current) message.info("没有需要替换的内容");
					return;
				}
				numbering.update(pages);
				queue.edit(doc.meta.bytes);
				onChange(true);
				setPage(focus?.index ?? visiblePage.current);
				setFocus(undefined);
				setRetry(n=>n+1);
				message.success("已替换 "+count+" 处");
				return;
			}
			const match = await doc.find(query,focus,report,action==="previous");
			if (seq!==operation.current) return;
			if (!match) {message.info("未找到匹配文本"); return;}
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
				return {...item,title:redo?"重做":"撤销",disabled:redo?doc.dirty||!history.canRedo:!doc.dirty&&!history.canUndo,
					onClick:()=>history.travel(redo)};
			}
			default:
				// Selection-specific commands cannot operate on the empty menu host.
				return {...item,disabled:true};
		}
	});
	return <div className="large-json-workspace json-editor-panel">
			<ContinuousMenu mode={mode} render={renderMenu}>
				{readOnly && <span title="当前文件无法按完整成员切分">只读</span>}
				<JsonDocumentActions large mode="json" status={!readOnly && status}
					validate={readOnly||disabled ? undefined : ()=>void run("validate")}
					indent={indent} setIndent={setIndent} format={readOnly||disabled ? undefined : ()=>void reformat(indent)}
					exportFile={progress||formatting||uploading ? undefined : onExport}
					saveActions={<>
						{local && onUpload && <Button icon={<CloudUploadOutlined/>} loading={uploading} disabled={disabled}
							title="上传云端" aria-label="上传云端" onClick={onUpload}/>}
						{(local?.save || (!local && !readOnly)) && <Button title="保存" aria-label="保存" icon={<SaveOutlined/>}
							loading={saving} disabled={disabled||!canSave}
							onClick={local?.save ?? (()=>void flush().catch(()=>{}))}/>}
					</>}/>
				{progress && <Button size="small" onClick={cancel}>取消{progress}</Button>}
			</ContinuousMenu>
			{searchOpen && <div className="continuous-search" role="search">
				<Input ref={input} placeholder="查找内容" title="区分大小写，按文本查找" disabled={!!progress} value={query} allowClear
					onChange={e=>{cancel();setQuery(e.target.value);setFocus(undefined);}}
					onPressEnter={e=>void run(e.shiftKey ? "previous" : "next")}/>
				<Button disabled={!query || disabled} onClick={()=>void run("previous")}>上一个</Button>
				<Button disabled={!query || disabled} onClick={()=>void run("next")}>下一个</Button>
				{!readOnly && <>
					<Input placeholder="替换为" value={replacement} allowClear disabled={!!progress}
						onChange={e=>setReplacement(e.target.value)} onPressEnter={()=>void run("replace")}/>
					<Button disabled={!focus || disabled} onClick={()=>void run("replace")}>替换</Button>
					<Button disabled={!query || disabled} onClick={()=>void run("all")}>全部替换</Button>
				</>}
				<Button type="text" aria-label="关闭查找" icon={<CloseOutlined/>} onClick={closeSearch}/>
			</div>}
			{numbering.error ? <Alert type="error" title={numbering.error} action={<Button onClick={numbering.retry}>重试</Button>}/> :
				!readOnly && !numbering.positions ? <Spin/> :
				<ContinuousJson onReady={onReady} foldState={foldState} locked={formatting || replacing} positions={numbering.positions} key={retry+"-"+mode} parts={meta.parts} array={meta.array} mode={mode}
					editors={editors} indent={doc.space} onMode={changeMode}
					load={index=>mode===Mode.text ? doc.inner(index) : doc.page(index)}
					initialPage={page} onVisible={index=>{visiblePage.current=index;}}
					onEdit={(index,text)=>edit(index,mode===Mode.text ? doc.wrap(text) : text)} focus={focus}/>}
	</div>;
});
