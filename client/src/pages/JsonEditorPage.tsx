import {verifySnapshot} from "../utils/jsonSnapshot.ts";
import {releasePipelineFile,importPipelineResult} from "../utils/jsonPipelineIndex.ts";
import {CloudUploadOutlined, SaveOutlined} from "@ant-design/icons";
import {preserveLayout} from "../utils/jsonLocalPatch.ts";
import {formatJsonWhitespace} from "../utils/jsonWhitespace.ts";
import {cachedLocalDraft,localLayout,samePageLayout,SourceChanged,canSaveLocal,localDirty,requestLocalWrite,reloadOriginal,saveOriginal,canPickLocal,importLocal,pickLocal,verifyLocal,readLocal} from "../utils/jsonLocal.ts";
import {prepareDocumentHistory,loadPrefs,cloudPrefs,setHistory,waitPrefs,forgetPrefs,historyFor,prefsFor,recordEdit,replay,savePrefs,updatePrefs} from "../utils/jsonPreferences.ts";
import type {TextBaseline} from "../utils/jsonTransfer.ts";
import {EditorWrites} from "../utils/editorWrites.ts";
import {useJsonAutosave} from "../components/jsonEditor/useJsonAutosave.tsx";
import {InvalidDraft} from "../utils/jsonAutosave.ts";
import {validateLargeText} from "../utils/jsonCompute.ts";
import {JSON_PREVIEW_INLINE_LIMIT} from "../utils/jsonFormatAsync.ts";
import {useJsonExportTarget} from "../utils/useJsonExportImport.ts";
import {guardDraft} from "../utils/draftGuard.ts";
import {randomId} from "../utils/randomId.ts";
import {useDataImportSuccess} from "../utils/dataImport.ts";
import {lazy,Suspense,useCallback, useEffect, useRef, useState} from "react";
import {showImportDraft} from "../utils/showImportDraft.tsx";
import {App, Button, Checkbox, Flex, Modal, Spin, Typography, message} from "antd";
import FileListPanel from "../components/jsonEditor/FileListPanel.tsx";
import LargeJsonPanel, {type LargeJsonHandle} from "../components/jsonEditor/LargeJsonPanel.tsx";
import {exportLargeJson, publishPages} from "../utils/largeJson.tsx";
import {MiB,pageThreshold} from "../utils/jsonPages.ts";
import {CloudRevisionConflict,transferCache} from "../utils/jsonPageCache.ts";
import JsonEditorPanel, {type JsonEditorPanelHandle} from "../components/jsonEditor/JsonEditorPanel.tsx";
import {
	createNewFile,
	downloadJsonFile,
	type JsonEditorFile
} from "../utils/jsonFile.ts";
import {
	clearAll,
	CloudFileMissing,
	createFile,
	deleteFile,
	displayFile,
	fetchFile,
	loadEditorState,
	listEditorFiles,
	setActiveFileId as storeActiveId,
	updateFile
} from "../utils/jsonEditorStorage.ts";


import type {Stage} from "../components/jsonEditor/PipelineDialog.tsx";
import type {PipelineSpec} from "../utils/jsonPipeline.ts";
import {documentBlob,documentVersion,replaceDocument} from "../utils/jsonDocumentPipeline.ts";
const PipelineDialog=lazy(()=>import("../components/jsonEditor/PipelineDialog.tsx"));

export default function JsonEditorPage() {
	const pageRef=useRef<HTMLDivElement>(null);
	const editorRef = useRef<JsonEditorPanelHandle>(null);
	const largeRef = useRef<LargeJsonHandle>(null);
	const [loading, setLoading] = useState(true);
	const [files, setFiles] = useState<JsonEditorFile[]>([]);
	const [activeFileId, setActiveId] = useState<string | null>(null);
	const [dirtyIds, setDirtyIds] = useState<Set<string>>(new Set());
	useEffect(() => guardDraft(() => dirtyIds.size > 0), [dirtyIds]);
	const temporary=files.some(file=>file.local==="memory");
	useEffect(()=>temporary ? guardDraft(()=>true,
		"JSON 编辑器有临时文档，请先上传，或导出后移除。") : undefined,[temporary]);
	const [importing, setImporting] = useState(false);
	const [importLabel, setImportLabel] = useState("");

	const activeFile = files.find((f) => f.id === activeFileId) ?? null;

	const loadSeq = useRef(0);
	const currentSelection=useRef(activeFileId);
	currentSelection.current=activeFileId;
	const writes = useRef(new EditorWrites());
	const setActiveFileId = (id: string | null) => writes.current.run("selection", () => storeActiveId(id));
	const saves = useRef(new Map<string,{content:string; baseline:TextBaseline}>());
	const [uploadingId,setUploadingId]=useState<string | null>(null);
	const uploading=uploadingId!==null;
	const [pipeline,setPipeline]=useState<{file:JsonEditorFile;stage:Stage;seq:number}>();
	const [epoch,setEpoch]=useState(0);
	// Keep the source dialog mounted across a successful switch to the result.
	const pendingView=useRef<{id:string;epoch:number;resolve:()=>void} | null>(null);
	function waitForView(id:string,epoch:number) {
		return new Promise<void>(resolve=>{pendingView.current={id,epoch,resolve};});
	}
	function viewReady() {
		const pending=pendingView.current;
		if(!pending || pending.id!==activeFileId || pending.epoch!==epoch) return;
		requestAnimationFrame(()=>requestAnimationFrame(()=>{
			if(pendingView.current!==pending) return;
			pendingView.current=null;
			pending.resolve();
		}));
	}
	const [,refresh]=useState(0);
	const [busy,setBusy]=useState(false);
	const [writing,setWriting]=useState(false);
	const lock=useRef(false);
	const {modal}=App.useApp();
	const local=activeFile?.local ? {
		dirty:dirtyIds.has(activeFile.id) || localDirty(activeFile.id),
		writing,
		save:canSaveLocal(activeFile.id) ? () => void manualSave(activeFile) : undefined
	} : undefined;
	function markDirty(id:string, dirty:boolean) {
		setDirtyIds(prev=>{
			if (prev.has(id)===dirty) return prev;
			const next=new Set(prev);
			if(dirty) next.add(id);
			else next.delete(id);
			return next;
		});
	}
	useEffect(()=>{
		const change = (event:Event)=>{
			const {id,removed,message:reason}=(event as CustomEvent).detail;
			if(removed) {
				forgetPrefs(id);
				saves.current.delete(id);
				markDirty(id,false);
				setFiles(prev=>prev.filter(f=>f.id!==id));
				setActiveId(prev=>prev===id?null:prev);
			} else {
				message.warning(reason);
				setFiles(prev=>prev.map(f=>f.id===id?{...f,local:"memory"}:f));
			}
		};
		const prefs = ()=>refresh(v=>v+1);
		window.addEventListener("json-local-change",change);
		window.addEventListener("json-prefs",prefs);
		return ()=>{
			window.removeEventListener("json-local-change",change);
			window.removeEventListener("json-prefs",prefs);
		};
	},[]);
	const [textConflict,setTextConflict]=useState<{id:string;open:boolean}>();
	const [reloading,setReloading]=useState(false);
	const conflicted=!!textConflict && textConflict.id===activeFileId;
	useEffect(()=>{setTextConflict(undefined);},[activeFileId]);
	const {queue,status,saving,canSave,buffered} = useJsonAutosave(activeFile?.large ? undefined : activeFile?.id,async () => {
		if (!activeFile) return;
		if(conflicted) throw new CloudRevisionConflict();
		const {id} = activeFile;
		const draft = saves.current.get(id);
		if (!draft) return;
		try {
			if (draft.content.length > JSON_PREVIEW_INLINE_LIMIT) await validateLargeText(draft.content);
			else JSON.parse(draft.content);
		} catch (e) {
			throw new InvalidDraft(e instanceof Error ? e.message : "JSON 格式错误");
		}
		if (saves.current.get(id) !== draft) return;
		const source=draft.baseline.content;
		const next=draft.content;
		if (next !== source) {
			const saved = await updateFile(id,{content:next},draft.baseline).catch(error=>{
				if(error instanceof CloudRevisionConflict && saves.current.has(id)) setTextConflict({id,open:true});
				throw error;
			});
			// The in-memory cursor may already have moved while the write was pending.
			const history=historyFor(id);
			if(history.steps.length && history.version===draft.baseline.textVersion)
				setHistory(id,{...history,version:saved.textVersion});
			const current = saves.current.get(id);
			if (!current) return;
			current.baseline = saved;
			// Preserve concurrent renames. Keep the committed content as our undo baseline.
			setFiles(prev => prev.map(f => f.id === id ? {...f,content:saved.content,updatedAt:saved.updatedAt,bytes:saved.bytes,textVersion:saved.textVersion,formatted:false} : f));
		}
		if (saves.current.get(id) !== draft) return;
		saves.current.delete(id);
		markDirty(id,!!activeFile.local && localDirty(id));
	},() => editorRef.current?.flushInput(), local,()=>{
		if(conflicted) {
			setTextConflict({id:textConflict.id,open:true});
			throw new CloudRevisionConflict();
		}
	});

	const restoreEditor = useCallback(async (preferredId?: string, imported?: JsonEditorFile) => {
		const seq = ++loadSeq.current;
		try {
			const state = await loadEditorState(preferredId);
			if (seq !== loadSeq.current) return;
			const large = state.files.find(f => f.id === imported?.id)?.large;
			if (large && imported?.large) transferCache(imported.large,large);
			setFiles(state.files);
			setDirtyIds(new Set(state.files.filter(f=>f.local && localDirty(f.id)).map(f=>f.id)));
			setActiveId(state.activeFileId);
		} catch (e) {
			if (seq === loadSeq.current) message.error(e instanceof Error ? e.message : "加载失败");
		} finally {
			if (seq === loadSeq.current) setLoading(false);
		}
	}, []);

	useDataImportSuccess("json", ({overwritten}) => {
		if (activeFile && !activeFile.local && overwritten.json?.includes(activeFile.name)) {
			queue.reset();
			saves.current.delete(activeFile.id);
			if (dirtyIds.has(activeFile.id)) {
				showImportDraft(activeFile.name, editorRef.current?.getContent() ?? activeFile.content);
				setDirtyIds(prev => {
					const next = new Set(prev);
					next.delete(activeFile.id);
					return next;
				});
			}
			// 卸载只在初始化时读取内容的编辑器，防止切换文件时回写旧内容。
			setLoading(true);
			setActiveId(null);
		} else if (activeFile) {
			const seq = ++loadSeq.current;
			void listEditorFiles().then(list => {
				if (seq !== loadSeq.current) return;
				setFiles(prev => {
					const existing = new Map(prev.map(f => [f.id, f]));
					return list.map(file => existing.get(file.id) ?? file);
				});
			}).catch(() => message.error("加载文件列表失败"));
			return;
		}
		void restoreEditor(activeFile?.id);
	});

	const flushActiveEditor = useCallback(async () => {
		if (largeRef.current) await largeRef.current.flush();
		else await queue.flush();
	},[queue]);
	const latestFlush = useRef(flushActiveEditor);
	latestFlush.current = flushActiveEditor;

	// A new document can take several seconds to create. Keep edits made during that request.
	const selectCreated = async (id: string, seq: number) => {
		// A later file selection wins, even when its GET is still pending.
		if (seq !== loadSeq.current) return;
		try {
			await latestFlush.current();
		} catch {
			message.warning("新文件已加入列表，当前页未保存，暂不切换");
			return;
		}
		if (seq !== loadSeq.current) return;
		setActiveId(id);
		await setActiveFileId(id).catch(() => message.warning("文件已创建，未能保存当前文件选择"));
	};

	const initial = useJsonExportTarget({
		flush: async () => {
			if (loading || importing || lock.current || busy || uploading) throw new Error("JSON 编辑器正在加载文件，请稍后重试");
			await flushActiveEditor();
		},
		open: async (saved, existing) => {
			// 创建请求期间用户可能刚打开编辑器。接管尚未完成的初次加载。
			const seq = ++loadSeq.current;
			setFiles(prev => [saved, ...(loading ? existing : prev).filter(file => file.id !== saved.id)]);
			setLoading(false);
			await selectCreated(saved.id,seq);
		}
	});
	useEffect(() => {
		const file = initial.current;
		void restoreEditor(file?.id,file).finally(() => { initial.current = undefined; });
	}, [restoreEditor, initial]);

	const activateFile = async (id: string, afterDelete=false) => {
		if(uploading) return;
		const seq = ++loadSeq.current;
		if (id === activeFileId) return;
		try {
			const full = await displayFile(await fetchFile(id));
			const previous = files.find(f => f.id === id)?.large;
			if (previous && full.large) transferCache(previous,full.large);
			if (seq !== loadSeq.current) return;
			if(!afterDelete) await latestFlush.current();
			if (seq !== loadSeq.current) return;
			setFiles(prev => prev.map(f => f.id === id ? full : f.local && f.content ? {...f,content:""} : f));
			const version=full.large ? String(full.large.revision) : full.textVersion;
			const history=historyFor(id);
			if(history.steps.length && history.version!==version) setHistory(id);
			setActiveId(id);
			pageRef.current?.focus({preventScroll:true});
			if(full.local) markDirty(id,localDirty(id));
			await setActiveFileId(id).catch(() => {
				if (seq === loadSeq.current) message.warning("保存当前文件选择失败");
			});
		} catch (e) {
			if (seq !== loadSeq.current) return;
			if(e instanceof SourceChanged) showConflict(id);
			else message.error(e instanceof Error ? e.message : "打开失败");
		}
	};

	const createFromScript = async (content:string|Blob) => {
		const seq = ++loadSeq.current;
		await flushActiveEditor();
		const name = (activeFile?.name ?? "JSON").replace(/\.json$/i, "") + "-转换.json";
		const saved = await importLocal(importPipelineResult(content),name);
		if(typeof content!=="string") {
			if(seq!==loadSeq.current) throw Error("文件已切换，请重新预览");
			const ready=waitForView(saved.id,epoch);
			setFiles(prev=>[saved,...prev]);
			setActiveId(saved.id);
			await Promise.all([ready,setActiveFileId(saved.id).catch(()=>message.warning("文件已创建，未能保存当前文件选择"))]);
			return;
		}
		setFiles(prev => [saved, ...prev]);
		await selectCreated(saved.id,seq);
	};

	const handleNew = async () => {
		const seq = ++loadSeq.current;
		try {
			await flushActiveEditor();
		} catch {
			return;
		}
		const names = files.map((f) => f.name);
		const file = createNewFile(names);
		try {
			const saved = await importLocal(new Blob([file.content]),file.name);
			setFiles((prev) => [saved, ...prev]);
			await selectCreated(saved.id,seq);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "新建失败");
		}
	};

	const handleImportFiles = async (fileList: FileList | File[]) => {
		const seq = ++loadSeq.current;
		const arr = Array.from(fileList);
		if (arr.length === 0) return;
		setImporting(true);
		try {
			await flushActiveEditor();
		} catch {
			setImporting(false);
			setImportLabel("");
			return;
		}

		let lastImportedId: string | null = null;
		for (const file of arr) {
			setImportLabel(`正在解析 ${file.name}…`);
			try {
				const saved = await importLocal(file,file.name);
				lastImportedId = saved.id;
				setFiles((prev) => [saved, ...prev]);
			} catch (error) {
				if (error instanceof Error && error.message === "已取消导入") break;
				message.error(`${file.name}：${error instanceof Error ? error.message : "导入失败"}`);
			}
		}
		if (lastImportedId) await selectCreated(lastImportedId,seq);
		setImporting(false);
		setImportLabel("");
	};

	const handleEditorChange = (content: string, options?: {replaying?: boolean}) => {
		if (!activeFile) return;
		const {id} = activeFile;
		const pending = saves.current.get(id);
		const baseline = pending?.baseline ?? activeFile;
		if (!options?.replaying) {
			const source=baseline.content;
			if (activeFile.local && (typeof prefsFor(id).indent==="number" || !source.includes("\n"))) {
				try {
					JSON.parse(content);
					content=preserveLayout(source,formatJsonWhitespace(source,0),formatJsonWhitespace(content,0));
				} catch { /* Keep incomplete edits verbatim so undo can recover them. */ }
			}
			const previous=pending?.content ?? source;
			if(previous===content) return;
			recordEdit(id,-1,previous,content,baseline.textVersion,baseline.textVersion);
		}
		saves.current.set(id,{content,baseline});
		setDirtyIds(prev => prev.has(id) ? prev : new Set(prev).add(id));
		// UTF-8 needs at most three bytes per UTF-16 code unit. Only measure
		// when a multi-byte character could change the ordinary file's delay.
		const bytes = content.length * 3 <= MiB || (content.length > MiB && content.length * 3 <= pageThreshold)
			? content.length : new Blob([content]).size;
		queue.edit(bytes);
	};

	const handleRename = async (id: string, name: string) => {
		const target = files.find((f) => f.id === id);
		if (!target || target.local) return;
		try {
			const saved = await updateFile(id, {name});
			setFiles((prev) =>
				prev.map((f) => (f.id === id ? {...f, name: saved.name, updatedAt: saved.updatedAt} : f))
			);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "重命名失败");
		}
	};

	const handleDelete = async (id: string) => {
		const seq=++loadSeq.current;
		try {
			await waitPrefs(id);
			await deleteFile(id);
			saves.current.delete(id);
			markDirty(id,false);
			setFiles(prev => prev.filter(f => f.id !== id));
			setActiveId(prev=>prev===id ? null : prev);
			if (seq!==loadSeq.current || activeFileId!==id) return;
			queue.reset();
			const next=files.find(f=>f.id!==id && !f.local);
			await setActiveFileId(null).catch(()=>message.warning("清除文件选择失败"));
			if(next && seq===loadSeq.current) await activateFile(next.id,true);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "删除失败");
		}
	};

	async function reloadCloud(unchanged:()=>boolean) {
		const seq=++loadSeq.current;
		const file=await fetchFile(id).catch(error=>{
			if(error instanceof CloudFileMissing) return null;
			throw error;
		});
		const full=file && await displayFile(file);
		if(seq!==loadSeq.current || !unchanged()) throw Error("当前编辑已变化，请重新确认");
		queue.reset();
		setTextConflict(undefined);
		setHistory(id);
		saves.current.delete(id);
		markDirty(id,false);
		if(!full) {
			forgetPrefs(id);
			setFiles(prev=>prev.filter(f=>f.id!==id));
			setActiveId(null);
			await setActiveFileId(null).catch(()=>message.warning("清除文件选择失败"));
			message.info("云端文件已删除，已关闭本地草稿");
			return;
		}
		setFiles(prev=>prev.map(f=>f.id===id ? full : f));
		setEpoch(value=>value+1);
	}

	const handleExport = async (id: string) => {
		try {
			let file = files.find((f) => f.id === id);
			if (!file) return;
			if(id!==activeFileId) {
				const draft=file.local ? cachedLocalDraft(id) : undefined;
				if(draft!==undefined) {
					await downloadJsonFile(file.name,draft);
					return;
				}
				file=await fetchFile(id);
			}
			if (file.large) {
				const meta = id === activeFileId ? await largeRef.current?.flush() : undefined;
				await exportLargeJson(id,file.name,meta ?? file.large);
				return;
			}
			if (id === activeFileId && editorRef.current) {
				file = {...file, content: editorRef.current.getContent()};
			}
			await downloadJsonFile(file.name, file.content);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "导出失败");
		}
	};

	const handleClearAll = async () => {
		++loadSeq.current;
		setBusy(true);
		const removed = new Set<string>();
		try {
			await clearAll(id=>removed.add(id));
			queue.reset();
			saves.current.clear();
			setFiles([]);
			setActiveId(null);
			setDirtyIds(new Set());
		} catch (e) {
			// Local records and cloud files cannot be deleted in one transaction.
			// Retain pending edits for every file that was not removed.
			if (removed.size) {
				for (const id of removed) saves.current.delete(id);
				if (activeFileId && removed.has(activeFileId)) {
					queue.reset();
					setActiveId(null);
				}
				setFiles(prev=>prev.filter(file=>!removed.has(file.id)));
				setDirtyIds(prev=>new Set([...prev].filter(id=>!removed.has(id))));
			}
			const reason=e instanceof Error ? e.message : "清空失败";
			message.error(removed.size ? `已移除 ${removed.size} 个本地记录，未能全部清空：${reason}` : reason);
		} finally {
			setBusy(false);
		}
	};

	const chooseLocal = async ()=>{
		const seq=++loadSeq.current;
		setImporting(true);
		setImportLabel("正在打开本地文件…");
		try {
			const selected=await pickLocal();
			if(!selected.length) return;
			setFiles(prev=>[...selected,...prev]);
			await selectCreated(selected[0].id,seq);
		} catch(e){message.error(e instanceof Error ? e.message:"打开失败");}
		finally {setImporting(false);setImportLabel("");}
	};

	// Both the toolbar and shortcut arrive here. Nothing in the idle queue writes a local file.
	function replaceLocal(file:JsonEditorFile,discard:boolean) {
		const {id}=file;
		if(activeFileId===id) {
			queue.reset();
			setEpoch(n=>n+1);
		}
		saves.current.delete(id);
		markDirty(id,false);
		if(discard || (!!file.large!==!!activeFile?.large && !historyFor(id).steps.some(step=>step.document))) setHistory(id);
		else {
			const history=historyFor(id);
			if(history.steps.length) setHistory(id,{...history,version:documentVersion(file)});
		}
		setFiles(prev=>prev.map(f=>f.id===id ? file : f));
	}

	function showConflict(id:string) {
		const file=files.find(f=>f.id===id);
		if(!file?.local) return;
		const recoverable=!file.large && (activeFileId===id || cachedLocalDraft(id)!==undefined);
		modal.confirm({
			title:"原始文件已被其他程序修改",
			content:<>
				<p>{file.name}</p>
				<p>已停止写入。重新加载会放弃此文件在编辑器中的未保存修改。</p>
				{recoverable &&
					<Button onClick={()=>void handleExport(id)}>导出当前内容</Button>}
			</>,
			cancelText:"取消",okText:"放弃修改并重新加载",okButtonProps:{danger:true},
			onOk:async()=>{
				setBusy(true);
				try {
					await waitPrefs(id);
					const fresh=await reloadOriginal(id);
					await loadPrefs(id);
					replaceLocal(fresh,true);
					if(activeFileId!==id) {
						await latestFlush.current();
						setActiveId(id);
					}
				} catch(e){message.error(e instanceof Error?e.message:"重新加载失败");}
				finally {setBusy(false);}
			}
		});
	}

	async function manualSave(file:JsonEditorFile) {
		if(lock.current || busy || uploading || importing || !canSaveLocal(file.id)) return;
		const {id,name}=file;
		const seq=++loadSeq.current;
		lock.current=true;
		const release=()=>{lock.current=false;setWriting(false);refresh(n=>n+1);};
		const fail=(error:unknown)=>{
			if(error instanceof SourceChanged) showConflict(id);
			else message.error(error instanceof Error ? error.message : "保存失败，未保存的修改仍在内存中");
		};
		const write=async(skip:boolean)=>{
			setWriting(true);
			try {
				// Browser write permission must be requested from a user gesture.
				await requestLocalWrite(id);
				await flushActiveEditor();
				await waitPrefs(id);
				if(seq!==loadSeq.current || !localDirty(id)) return;
				const layout=localLayout(id);
				const saved=await saveOriginal(id);
				const reindexed=historyFor(id).steps.some(step=>step.pages) && !samePageLayout(layout,saved.large);
				replaceLocal(saved,reindexed);
				if(reindexed) message.warning("保存后分块边界已变化或无法确认，已清除旧的撤销记录");
				if(skip) {
					try {await savePrefs(id,{skipOverwriteConfirm:true});}
					catch {message.warning("原文件已保存，未能记录提醒偏好");}
				}
				message.success("已保存原文件");
			} catch(e){fail(e);}
			finally {release();}
		};
		if(prefsFor(id).skipOverwriteConfirm===true) return write(false);
		try {
			setBusy(true);
			await flushActiveEditor();
			if(seq!==loadSeq.current || !localDirty(id)) {
				release();
				return;
			}
			let skip=false;
			modal.confirm({
				title:"确认覆盖原文件？",
				content:<Flex vertical gap="small">
					<Typography.Text strong style={{overflowWrap:"anywhere"}}>{name}</Typography.Text>
					<span>保存会替换磁盘上的原文件，原内容可能无法恢复。</span>
					<Checkbox onChange={e=>{skip=e.target.checked;}}>此文件不再提醒</Checkbox>
				</Flex>,
				okText:"确认保存",cancelText:"取消",
				onCancel:release,onOk:()=>{void write(skip);}
			});
		} catch(e){release();fail(e);}
		finally {setBusy(false);}
	}

	const upload = async (file=activeFile)=>{
		if(!file?.local || uploading || importing || busy || lock.current) return;
		// Upload replaces a local ID. Invalidate an earlier selection even if
		// it has already fetched the target and is waiting on the editor flush.
		++loadSeq.current;
		const {id,name}=file;
		const selected=id===activeFileId;
		setUploadingId(id);
		try {
			// Reopen inactive sources on the user gesture to request read access and verify the original.
			if(!selected && file.local!=="memory") file=await fetchFile(id);
			const meta=selected ? await largeRef.current?.flush() : file.large;
			if(selected && !meta) await queue.flush();
			await waitPrefs(id);
			await verifyLocal(id);
			const saved:JsonEditorFile=meta ? await publishPages(file,meta) :
				await createFile({id:randomId(),name,content:await readLocal(id,0),updatedAt:Date.now()});
			try {
				await verifyLocal(id);
				await savePrefs(saved.id,cloudPrefs(id));
			}
			catch(e){await deleteFile(saved.id);throw e;}
			setFiles(prev=>[saved,...prev]);
			if(currentSelection.current===id) {
				setActiveId(saved.id);
				await setActiveFileId(saved.id).catch(()=>message.warning("未能保存当前文件选择"));
			}
			try {
				await deleteFile(id);
				markDirty(id,false);
				setFiles(prev=>prev.filter(f=>f.id!==id));
			} catch {message.warning("已上传，未能移除原本地记录");}
			message.success("已上传云端");
		} catch(e){message.error(e instanceof Error ? e.message:"上传失败");}
		finally {setUploadingId(null);}
	};

	const focusAfterTravel=useRef(false);
	useEffect(()=>{
		if(focusAfterTravel.current) {
			focusAfterTravel.current=false;
			if(editorRef.current) editorRef.current.focus();
			else pageRef.current?.focus({preventScroll:true});
		}
	},[epoch]);

	async function openPipeline(stage:Stage) {
		if(!activeFile || busy || uploading || importing || lock.current) return;
		const seq=++loadSeq.current;
		setBusy(true);
		try {
			editorRef.current?.flushInput();
			const expected=saves.current.get(activeFile.id)?.content ?? activeFile.content;
			const meta=await largeRef.current?.flush();
			if(!meta) await queue.flush();
			const file=await fetchFile(activeFile.id);
			if(seq!==loadSeq.current) return;
			if(meta ? meta.revision!==file.large?.revision : !!file.large || file.content!==expected)
				throw Error("文件已经变化，请重新打开");
			if(meta && file.large && !file.local) {
				transferCache(meta,file.large);
				file.large.metrics??=meta.metrics;
			}
			setPipeline({file,stage,seq});
		} catch(e){message.error(e instanceof Error ? e.message:"打开脚本失败");}
		finally {setBusy(false);}
	}

	function clearRoot() {
		if(!activeFile?.large || busy || uploading || importing || lock.current) return;
		const seq=loadSeq.current;
		modal.confirm({
			title:"清空根节点中的所有成员？",
			content:"将保留最外层括号。清空前会建立撤销快照，并替换之前的编辑历史。云端文档会同步更新。",
			okText:"清空",cancelText:"取消",okButtonProps:{danger:true},
			async onOk() {
				if(seq!==loadSeq.current || lock.current) return;
				setBusy(true);
				try {
					const meta=await largeRef.current?.flush();
					const file=await fetchFile(activeFile.id);
					if(!meta || meta.revision!==file.large?.revision) throw Error("文档已变化，请重新打开");
					const {signal}=new AbortController();
					const before=await documentBlob(file,signal);
					try {
						await verifySnapshot(before,signal);
						if(seq!==loadSeq.current) {releasePipelineFile(before);return;}
					} catch(error) {
						releasePipelineFile(before);
						throw error;
					}
					await publishResult(file,new Blob([meta.array?"[]":"{}"]),before);
				} catch(error) {
					message.error(error instanceof Error?error.message:"无法清空根节点");
				} finally {setBusy(false);}
			}
		});
	}

	async function publishResult(file:JsonEditorFile,after:Blob,before?:Blob,redo=false) {
		const {id}=file;
		const history=historyFor(id);
		const next=before ? prepareDocumentHistory(id,before,after)
			: {...history,position:history.position+(redo?1:-1)};
		const saved=await replaceDocument(file,after,before);
		next.version=documentVersion(saved);
		setHistory(id,next);
		queue.reset();
		saves.current.delete(id);
		setFiles(items=>items.map(item=>item.id===id?saved:item));
		markDirty(id,!!saved.local && localDirty(id));
		updatePrefs(id,{currentPage:1,contentMode:"json"});
		const ready=before && waitForView(id,epoch+1);
		setEpoch(n=>n+1);
		await ready;
	}

	const travel=async (redo:boolean)=>{
		if(!activeFile || busy || lock.current || uploading || importing) return;
		const {id}=activeFile;
		largeRef.current?.syncInput();
		editorRef.current?.flushInput();
		const checkpoint=historyFor(id);
		const snapshot=checkpoint.steps[checkpoint.position-(redo?0:1)]?.document;
		if(snapshot) {
			setBusy(true);
			try {
				await flushActiveEditor();
				const file=await fetchFile(id);
				if(historyFor(id)!==checkpoint || documentVersion(file)!==checkpoint.version)
					throw Error("文档有新修改，请重新执行撤销或重做");
				await publishResult(file,redo?snapshot.after:snapshot.before,undefined,redo);
			} catch(e){message.error(e instanceof Error ? e.message:"恢复失败");}
			finally {setBusy(false);}
			return;
		}
		if(!activeFile.large) {
			const history=historyFor(id);
			const step=history.steps[history.position-(redo?0:1)];
			if(!step) return;
			const pending=saves.current.get(id);
			const base=pending?.baseline ?? activeFile;
			if(step.part!==-1 || history.version!==base.textVersion) {
				setHistory(id);
				message.warning("文档版本已变化，已清除旧的撤销记录");
				return;
			}
			try {
				const next=replay(pending?.content ?? base.content,step,redo);
				setHistory(id,{...history,position:history.position+(redo?1:-1)});
				handleEditorChange(next,{replaying:true});
				focusAfterTravel.current=true;
				setEpoch(v=>v+1);
			} catch(e) {message.error(e instanceof Error ? e.message:"恢复失败");}
			return;
		}
		try { await largeRef.current?.travel(redo); }
		catch(e) {message.error(e instanceof Error ? e.message:"恢复失败");}
	};
	const id=activeFile?.id ?? "";
	useEffect(()=>{if(pendingView.current && pendingView.current.id!==id) {
			pendingView.current.resolve();
			pendingView.current=null;
		}
		if(pipeline && pipeline.file.id!==id && !pendingView.current) setPipeline(undefined);},[id,pipeline]);
	const prefs=prefsFor(id);
	const onPrefs=(patch:Record<string,unknown>)=>updatePrefs(id,patch);
	const undo=historyFor(id);
	// Capture before CodeMirror and the structured views handle their own history.
	const travelRef=useRef(travel);
	travelRef.current=travel;
	useEffect(()=>{
		const root=pageRef.current;
		if(!root) return;
		function dispatch(event:Event,redo:boolean) {
			const target=event.target;
			if(!(target instanceof HTMLElement) || target.closest("input:not(.jse-hidden-input),textarea,.cm-search,.jse-search,.ant-modal") ||
				(target!==root && !target.closest(".json-editor-container,.large-json-workspace"))) return;
			event.preventDefault();
			event.stopPropagation();
			if(target.isContentEditable && target.closest(".jse-tree-mode,.jse-table-mode")) target.blur();
			void travelRef.current(redo);
		}
		const key=(e:KeyboardEvent)=>{
			if(e.isComposing || e.altKey || !(e.ctrlKey || e.metaKey)) return;
			const key=e.key.toLowerCase();
			if(key==="z" || key==="y") dispatch(e,key==="y" || e.shiftKey);
		};
		const input=(e:InputEvent)=>{
			if(e.inputType==="historyUndo" || e.inputType==="historyRedo") dispatch(e,e.inputType==="historyRedo");
		};
		root.addEventListener("keydown",key,true);
		root.addEventListener("beforeinput",input,true);
		return ()=>{
			root.removeEventListener("keydown",key,true);
			root.removeEventListener("beforeinput",input,true);
		};
	},[loading]);

	if (loading) {
		return (
			<Flex align="center" justify="center" style={{height: "100%"}}>
				<Spin size="large" />
			</Flex>
		);
	}

	return (
		<div ref={pageRef} tabIndex={-1} className="json-editor-page" inert={uploading || busy || writing || lock.current || !!pipeline}>
			<Modal open={conflicted && textConflict.open} title="云端文件已变更" confirmLoading={reloading}
				okText="确认放弃并重新打开" okButtonProps={{danger:true}} cancelText="保留草稿"
				onCancel={()=>{if(!reloading) setTextConflict({id,open:false});}}
				onOk={async()=>{
					editorRef.current?.flushInput();
					const draft=saves.current.get(id);
					setReloading(true);
					try {
						await reloadCloud(()=>{editorRef.current?.flushInput();return draft===saves.current.get(id);});
					} catch(error) {message.error(error instanceof Error ? error.message : "重新打开失败");}
					finally {setReloading(false);}
				}}>
				<p>已暂停保存。重新打开会丢弃未保存的本地修改。若云端文件已删除，草稿将关闭。</p>
				<Button disabled={reloading} onClick={()=>void handleExport(id)}>导出完整副本</Button>
			</Modal>
			{pipeline && (pipeline.file.id===id || pendingView.current?.id===id) && <Suspense fallback={<Spin/>}>
				<PipelineDialog key={pipeline.file.id} file={pipeline.file} start={pipeline.stage} initial={prefs.pipeline as PipelineSpec|undefined}
					onClose={()=>setPipeline(undefined)} onCreate={createFromScript}
					onApply={async(before,after)=>{
						if(loadSeq.current!==pipeline.seq) throw Error("文件已切换，请重新预览");
						await publishResult(pipeline.file,after,before);
					}}/>
			</Suspense>}
			<Flex className="json-editor-page-body flex-1" gap="middle">
				<FileListPanel
					files={files}
					activeFileId={activeFileId}
					dirtyIds={dirtyIds}
					importing={importing}
					importLabel={importLabel}
					onSelect={(id) => void activateFile(id)}
					onNew={() => void handleNew()}
					onPick={canPickLocal()?()=>void chooseLocal():undefined}
					onImportFiles={(list) => void handleImportFiles(list)}
					onRename={(id, name) => void handleRename(id, name)}
					onDelete={(id) => void handleDelete(id)}
					onExport={(id) => void handleExport(id)}
					onUpload={file => void upload(file)}
					uploadingId={uploadingId}
					onClearAll={() => void handleClearAll()}
				/>
				{activeFile?.large ? (
					<LargeJsonPanel name={activeFile.name} reloadCloud={reloadCloud} onClearRoot={clearRoot} onReady={viewReady} onPipeline={stage=>void openPipeline(stage)} key={id+epoch} local={local} uploading={uploadingId===id}
						onUpload={()=>void upload()} prefs={prefs} onPrefs={onPrefs} history={{canUndo:undo.position>0,canRedo:undo.position<undo.steps.length,travel}} ref={largeRef} id={activeFile.id}
						meta={activeFile.large} onExport={() => void handleExport(activeFile.id)}
						onChange={(dirty,large) => {
							if (large) setFiles(prev => prev.map(f => f.id === activeFile.id ? {...f,large,updatedAt:Date.now()} : f));
							markDirty(id,dirty || (!!activeFile.local && localDirty(id)));
						}}/>
				) : activeFile ? (
					<JsonEditorPanel onBuffered={queue.bufferInput} onCell={queue.holdCell} onReady={viewReady} onPipeline={stage=>void openPipeline(stage)}
						ref={editorRef}
						key={id+epoch} prefs={prefs} onPrefs={onPrefs}
						fileId={activeFile.id}
						fileName={activeFile.name}
						history={{canUndo: buffered || undo.position > 0, canRedo: !buffered && undo.position < undo.steps.length, travel}}
						saveStatus={status}
						saveActions={<>
							{activeFile.local && <Button icon={<CloudUploadOutlined />} title="上传云端" aria-label="上传云端"
								loading={uploadingId===id} onClick={()=>void upload()} />}
							{(!activeFile.local || local?.save) && <Button icon={<SaveOutlined />} title="保存" aria-label="保存"
								loading={saving} disabled={!canSave}
								onClick={activeFile.local ? local?.save : ()=>void queue.flush().catch(()=>{})} />}
						</>}
						initialContent={saves.current.get(id)?.content ?? activeFile.content}
						initialMode="text"
						onChange={handleEditorChange}

					/>
				) : (
					<Flex align="center" justify="center" className="flex-1">
						<Typography.Text type="secondary">请新建或导入 JSON 文件</Typography.Text>
					</Flex>
				)}
			</Flex>
		</div>
	);
}
