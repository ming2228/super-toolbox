import {exactJson} from "../../utils/exactJson.ts";
import {copyToClipboard} from "../../utils/utils.ts";
import {lazy, Suspense, forwardRef, useEffect, useImperativeHandle, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {Alert, Flex, message} from "antd";
import JsonDocumentActions from "./JsonDocumentActions.tsx";
import {
	Mode,
	createJSONEditor,
	type Content,
	type JsonEditor,
	type OnRenderMenu,
	isContentParseError,
	isContentValidationErrors,
	isTextContent
} from "vanilla-jsoneditor-cn";
import "vanilla-jsoneditor-cn/themes/jse-theme-dark.css";
import {
	downloadJsonFile,
	formatJson,
	isLargeJson,
	validateJson
} from "../../utils/jsonFile.ts";
import {JSON_PREVIEW_INLINE_LIMIT, parseJsonImportAsync} from "../../utils/jsonFormatAsync.ts";
import {
	analyzeJsonEditorContent,
	convertJsonEditorContent,
	restrictJsonViewMenu,
	type JsonEditorConversion
} from "../../utils/jsonEditorContent.ts";

const ScriptDialog = lazy(() => import("./ScriptDialog.tsx"));

export type EditorViewMode = "tree" | "text";

type JsonEditorContentErrors = NonNullable<ReturnType<JsonEditor["validate"]>>;
type JsonEditorChangeStatus = {contentErrors?: JsonEditorContentErrors};

export interface JsonEditorPanelHandle {
	flushInput: () => void;
	focus: () => void;
	getContent: () => string;
	setContent: (content: string) => void;
}

type DocumentHistory = {canUndo: boolean; canRedo: boolean; travel: (redo: boolean) => void};

interface Props {
	onReady?:()=>void;
	onPipeline:(stage:"filter"|"sort",legacy:()=>void)=>void;
	history: DocumentHistory;
	prefs?: Record<string,unknown>;
	onPrefs?: (patch:Record<string,unknown>)=>void;
	saveStatus?: React.ReactNode;
	saveActions?: React.ReactNode;
	fileId: string;
	fileName: string;
	initialContent: string;
	initialMode?: EditorViewMode;
	onCreate: (content:string) => Promise<void>;
	onChange?: (content: string, options?: {immediate?: boolean}) => void;
}

function resolveStartMode(content: string, initialMode?: EditorViewMode): Mode {
	if (!analyzeJsonEditorContent(content).structured) return Mode.text;
	if (initialMode === "text") return Mode.text;
	if (initialMode === "tree") return Mode.tree;
	if (isLargeJson(content) || !content.trim().includes("\n")) return Mode.text;
	return Mode.tree;
}

function contentToText(content: Content): string {
	if (isTextContent(content)) return content.text;
	try {
		return exactJson.stringify(content.json, null, 2) ?? "";
	} catch {
		return "";
	}
}

function toTextContent(text: string): Content {
	return {text};
}

function renderMenuForContent(structured: boolean, open: (stage:"filter"|"sort") => void, history: DocumentHistory): OnRenderMenu {
	return (items, context) => {
		if (context.modal) return items;
		return restrictJsonViewMenu(items, structured).map(item => {
			if (item.type !== "button") return item;
			if (item.className === "jse-transform") return {...item, title:"脚本转换与过滤", onClick:()=>open("filter")};
			if (item.className === "jse-sort") return {...item,title:"脚本排序",onClick:()=>open("sort")};
			if (item.className === "jse-undo" || item.className === "jse-redo") {
				const redo = item.className === "jse-redo";
				return {...item, disabled: !(redo ? history.canRedo : history.canUndo),
					title: redo ? "重做 (Ctrl/⌘+Shift+Z)" : "撤销 (Ctrl/⌘+Z)", onClick: () => history.travel(redo)};
			}
			return item;
		});
	};
}

const JsonEditorPanel = forwardRef<JsonEditorPanelHandle, Props>(function JsonEditorPanel(
	{onReady,onPipeline,fileId, fileName, initialContent, initialMode, onChange, onCreate, history, saveStatus, saveActions, prefs,onPrefs},
	ref
) {
	const travelRef = useRef(history.travel);
	travelRef.current = history.travel;
	const {canUndo, canRedo} = history;
	const [menu, setMenu] = useState<HTMLElement | null>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<JsonEditor | null>(null);
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;

	const modeRef = useRef<Mode>(Mode.text);
	const [contentState, setContentState] = useState(() => analyzeJsonEditorContent(initialContent));
	const [indentSpace, setIndentSpace] = useState(Number(prefs?.indent ?? 2));
	const viewString = useRef(false);
	const unwrapped = useRef(false);
	const toDocument = (text:string) => {
		if(unwrapped.current) {
			try { JSON.parse(text); return JSON.stringify(text); } catch { return text; }
		}
		if(!viewString.current) return text;
		try { const inner=JSON.parse(text); if(typeof inner==="string") return inner; } catch { /* pending draft */ }
		return text;
	};
	const lastView = useRef<string|undefined>(undefined);
	const [scriptSource, setScriptSource] = useState<string>();
	const [validationError, setValidationError] = useState("");

	const getContentFromEditor = (): string => {
		const editor = editorRef.current;
		if (!editor) return "";
		try {
			return contentToText(editor.get());
		} catch {
			return "";
		}
	};

	const pipelineRef=useRef(onPipeline);
	pipelineRef.current=onPipeline;
	const openScript = (stage:"filter"|"sort") => {
		editorRef.current?.validate();
		const current = getContentFromEditor();
		try {JSON.parse(current);}
		catch {message.error("请先修正 JSON 格式"); return;}
		const legacy=()=>setScriptSource(current);
		if(!analyzeJsonEditorContent(current).structured || unwrapped.current) legacy();
		else pipelineRef.current(stage,legacy);
	};

	const setExactTextInEditor = (content: string, preferTextMode = false) => {
		const editor = editorRef.current;
		if (!editor) return;
		const nextState = analyzeJsonEditorContent(content);
		setContentState(nextState);
		if ((preferTextMode || !nextState.structured) && modeRef.current !== Mode.text) {
			modeRef.current = Mode.text;
			editor.updateProps({mode: Mode.text});
		}
		lastView.current=content;
		editor.set(toTextContent(content));
	};

	useImperativeHandle(ref, () => ({
		// TextMode buffers onChange for 300 ms. validate drains it synchronously.
		flushInput: () => { editorRef.current?.validate(); },
		focus: () => editorRef.current?.focus(),
		getContent: getContentFromEditor,
		setContent: (content: string) => setExactTextInEditor(content)
	}));

	useEffect(() => {
		if (!containerRef.current) return;
		let shown=initialContent;
		try {
			if(typeof prefs?.indent==="number" || !shown.includes("\n")) shown=formatJson(shown,indentSpace);
			if(prefs?.contentMode==="json" && analyzeJsonEditorContent(shown).conversion==="to-json"){
				shown=convertJsonEditorContent(shown,"to-json",indentSpace);
				unwrapped.current=true;
			}
			if(prefs?.contentMode==="string" && analyzeJsonEditorContent(shown).structured){
				shown=convertJsonEditorContent(shown,"to-string",0);
				viewString.current=true;
			}
		} catch { /* keep invalid drafts editable */ }
		lastView.current=shown;
		const startMode = analyzeJsonEditorContent(shown).structured && prefs?.viewMode==="table" ? Mode.table :
			resolveStartMode(shown,prefs?.viewMode==="tree" ? "tree" : initialMode);
		modeRef.current = startMode;
		const initialState = analyzeJsonEditorContent(shown);
		setContentState(initialState);

		const editor = createJSONEditor({
			target: containerRef.current,
			props: {
				content: toTextContent(shown),
				parser: exactJson,
				mode: startMode,
				mainMenuBar: true,
				navigationBar: true,
				statusBar: true,
				askToFormat: false,
				onRenderMenu: renderMenuForContent(initialState.structured, openScript, {canUndo, canRedo, travel: redo => travelRef.current(redo)}),
				onChange: (content: Content, _prev: Content, status: JsonEditorChangeStatus) => {
					const text = contentToText(content);
					setContentState(analyzeJsonEditorContent(text));
					setValidationError("");
					const errors = status.contentErrors;
					if (errors) {
						if (isContentParseError(errors)) {
							setValidationError(errors.parseError.message);
						} else if (isContentValidationErrors(errors)) {
							setValidationError(errors.validationErrors.map((e) => e.message).join("; "));
						}
					}
					if(text!==lastView.current) {
						lastView.current=text;
						onChangeRef.current?.(toDocument(text));
					}
				},
				onChangeMode: (next: Mode) => {
					modeRef.current = next;
					onPrefs?.({viewMode:next});
				},
				onError: (err: Error) => {
					message.error(err.message || "编辑器错误");
				}
			}
		});
		editorRef.current = editor;
		onReady?.();

		// The editor replaces its menu when changing view modes.
		const root = containerRef.current;
		let current: HTMLElement | null = null;
		const syncMenu = () => {
			if (current && root.contains(current)) return;
			current = root.querySelector<HTMLElement>(".jse-menu");
			setMenu(current);
		};
		syncMenu();
		const observer = new MutationObserver(syncMenu);
		observer.observe(root, {childList: true, subtree: true});

		return () => {
			observer.disconnect();
			void editor.destroy();
			editorRef.current = null;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- recreate when file changes
	}, [fileId]);

	useEffect(() => {
		const editor = editorRef.current;
		if (!editor) return;
		editor.updateProps({onRenderMenu: renderMenuForContent(contentState.structured, openScript, {canUndo, canRedo, travel: redo => travelRef.current(redo)})});
		if (!contentState.structured && modeRef.current !== Mode.text) {
			modeRef.current = Mode.text;
			editor.updateProps({mode: Mode.text});
		}
	}, [contentState.structured, canUndo, canRedo]);

	const runValidate = async () => {
		const content = getContentFromEditor();
		if (content.length > JSON_PREVIEW_INLINE_LIMIT) {
			try {
				await parseJsonImportAsync(content);
				setValidationError("");
				message.success("JSON 合法");
			} catch (e) {
				const msg = e instanceof Error ? e.message : "JSON 不合法";
				setValidationError(msg);
				message.error(msg);
			}
			return;
		}
		const res = validateJson(content);
		if (res.ok) {
			setValidationError("");
			message.success("JSON 合法");
		} else {
			setValidationError(res.error);
			message.error(res.error);
		}
	};

	const applyFormat = () => {
		editorRef.current?.validate();
		try {
			const next = formatJson(getContentFromEditor(), indentSpace);
			setExactTextInEditor(next, true);
			onPrefs?.({indent:indentSpace});
			setValidationError("");
		} catch (e) {
			const msg = e instanceof Error ? e.message : "操作失败";
			setValidationError(msg);
			message.error(msg);
		}
	};

	const applyConversion = (conversion: JsonEditorConversion) => {
		editorRef.current?.validate();
		try {
			const next = convertJsonEditorContent(getContentFromEditor(), conversion, indentSpace);
			setExactTextInEditor(next, true);
			if(conversion==="to-string") {
				viewString.current=!unwrapped.current;
				unwrapped.current=false;
			} else {
				unwrapped.current=!viewString.current;
				viewString.current=false;
			}
			onPrefs?.({contentMode:conversion==="to-string"?"string":"json",indent:indentSpace});
			setValidationError("");
		} catch (e) {
			message.error(e instanceof Error ? e.message : "转换失败");
		}
	};

	const handleCopy = async () => {
		const content = getContentFromEditor();
		try {
			await copyToClipboard(content);
			message.success("已复制到剪贴板");
		} catch {
			message.error("复制失败");
		}
	};

	const conversion = contentState.conversion;

	const handleExport = () => {
		downloadJsonFile(fileName, getContentFromEditor());
	};

	return (
		<Flex vertical className="json-editor-panel flex-1" gap="small">
			{menu && createPortal(
				<JsonDocumentActions status={saveStatus} saveActions={saveActions}
					mode={conversion ? conversion==="to-string"?"json":"str" : undefined}
					convert={conversion ? ()=>applyConversion(conversion) : undefined}
					validate={runValidate} indent={indentSpace} setIndent={setIndentSpace} format={applyFormat}
					copy={handleCopy} exportFile={handleExport}/>, menu
			)}
			{scriptSource !== undefined && <Suspense fallback={<span>正在加载脚本编辑器…</span>}>
				<ScriptDialog source={scriptSource}
					initialScript={prefs?.script as import("./scriptFavorites.ts").Script|undefined}
					onScript={onPrefs ? script=>onPrefs({script}) : undefined} onClose={() => setScriptSource(undefined)}
					onCreate={async text => {await onCreate(text); setScriptSource(undefined);}}
					onApply={text => {
						if (scriptSource !== getContentFromEditor()) {
							message.warning("原文档已变化，请新建文档或重新运行");
							return;
						}
						viewString.current=false;
						unwrapped.current=false;
						onPrefs?.({contentMode:"json"});
						setExactTextInEditor(text, true);
						onChangeRef.current?.(text, {immediate:true});
						setValidationError("");
						setScriptSource(undefined);
					}}/>
			</Suspense>}
			{validationError && <Alert type="error" showIcon message={validationError} />}
			<div ref={containerRef} className="json-editor-container jse-theme-dark flex-1" />
		</Flex>
	);
});

export default JsonEditorPanel;
