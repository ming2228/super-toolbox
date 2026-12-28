import {exactJson} from "../../utils/exactJson.ts";
import {copyToClipboard} from "../../utils/utils.ts";
import {lazy, Suspense, forwardRef, useEffect, useImperativeHandle, useRef, useState} from "react";
import {Alert, Button, Flex, InputNumber, Space, Typography, message} from "antd";
import {CopyOutlined, DownloadOutlined, VerticalAlignMiddleOutlined} from "@ant-design/icons";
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
import {validateLargeText} from "../../utils/jsonCompute.ts";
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
	getContent: () => string;
	setContent: (content: string) => void;
}

interface Props {
	saveStatus?: React.ReactNode;
	paged?: boolean;
	pageIndent?: number;
	onPageFormat?: (space: number) => void;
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

function renderMenuForContent(structured: boolean, open: () => void): OnRenderMenu {
	return (items, context) => context.modal ? items : restrictJsonViewMenu(items, structured).map(item =>
		item.type === "button" && item.className === "jse-transform"
			? {...item, title:"脚本转换", onClick:open} : item);
}

const JsonEditorPanel = forwardRef<JsonEditorPanelHandle, Props>(function JsonEditorPanel(
	{fileId, fileName, initialContent, initialMode, onChange, onCreate, paged, pageIndent, onPageFormat,saveStatus},
	ref
) {
	const containerRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<JsonEditor | null>(null);
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;

	const modeRef = useRef<Mode>(Mode.text);
	const [contentState, setContentState] = useState(() => analyzeJsonEditorContent(initialContent));
	const [indentSpace, setIndentSpace] = useState(pageIndent ?? 2);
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

	const openScript = () => {
		const current = getContentFromEditor();
		try {JSON.parse(current);}
		catch {message.error("请先修正 JSON 格式"); return;}
		setScriptSource(current);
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
		editor.set(toTextContent(content));
	};

	useImperativeHandle(ref, () => ({
		// TextMode buffers onChange for 300 ms. validate drains it synchronously.
		flushInput: () => { editorRef.current?.validate(); },
		getContent: getContentFromEditor,
		setContent: (content: string) => setExactTextInEditor(content)
	}));

	useEffect(() => {
		if (!containerRef.current) return;
		const startMode = resolveStartMode(initialContent, initialMode);
		modeRef.current = startMode;
		const initialState = analyzeJsonEditorContent(initialContent);
		setContentState(initialState);

		const editor = createJSONEditor({
			target: containerRef.current,
			props: {
				content: toTextContent(initialContent),
				parser: exactJson,
				mode: startMode,
				mainMenuBar: true,
				navigationBar: true,
				statusBar: true,
				askToFormat: false,
				onRenderMenu: renderMenuForContent(initialState.structured, openScript),
				onChange: (content: Content, _prev: Content, status: JsonEditorChangeStatus) => {
					const text = contentToText(content);
					if (!paged) setContentState(analyzeJsonEditorContent(text));
					setValidationError("");
					const errors = status.contentErrors;
					if (errors) {
						if (isContentParseError(errors)) {
							setValidationError(errors.parseError.message);
						} else if (isContentValidationErrors(errors)) {
							setValidationError(errors.validationErrors.map((e) => e.message).join("; "));
						}
					}
					onChangeRef.current?.(text);
				},
				onChangeMode: (next: Mode) => {
					modeRef.current = next;
				},
				onError: (err: Error) => {
					message.error(err.message || "编辑器错误");
				}
			}
		});
		editorRef.current = editor;

		return () => {
			void editor.destroy();
			editorRef.current = null;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- recreate when file changes
	}, [fileId]);

	useEffect(() => {
		const editor = editorRef.current;
		if (!editor) return;
		editor.updateProps({onRenderMenu: renderMenuForContent(contentState.structured, openScript)});
		if (!contentState.structured && modeRef.current !== Mode.text) {
			modeRef.current = Mode.text;
			editor.updateProps({mode: Mode.text});
		}
	}, [contentState.structured]);

	const runValidate = async () => {
		const content = getContentFromEditor();
		if (paged || content.length > JSON_PREVIEW_INLINE_LIMIT) {
			try {
				if (paged) await validateLargeText(content);
				else await parseJsonImportAsync(content);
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
		if (onPageFormat) return onPageFormat(indentSpace);
		try {
			const next = formatJson(getContentFromEditor(), indentSpace);
			setExactTextInEditor(next, true);
			onChange?.(next, {immediate: true});
			setValidationError("");
		} catch (e) {
			const msg = e instanceof Error ? e.message : "操作失败";
			setValidationError(msg);
			message.error(msg);
		}
	};

	const applyConversion = (conversion: JsonEditorConversion) => {
		try {
			const next = convertJsonEditorContent(getContentFromEditor(), conversion, indentSpace);
			setExactTextInEditor(next, true);
			onChangeRef.current?.(next, {immediate: true});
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

	const handleExport = () => {
		downloadJsonFile(fileName, getContentFromEditor());
	};

	return (
		<Flex vertical className="json-editor-panel flex-1" gap="small">
			<Flex align="center" justify="space-between" wrap="wrap" gap="small">
				<Flex gap="small" align="center" wrap>
					<Typography.Text strong>{fileName}</Typography.Text>
					{saveStatus}
				</Flex>
				<Space wrap>
					<Button onClick={openScript}>脚本转换</Button>
					{!paged && contentState.conversion && (
						<Button onClick={() => applyConversion(contentState.conversion!)}>
							{contentState.conversion === "to-json" ? "转换成 JSON" : "转换成 JSON 字符串"}
						</Button>
					)}
					<Button onClick={() => void runValidate()}>校验</Button>
					<Space.Compact>
						<InputNumber
							min={0}
							max={10}
							value={indentSpace}
							onChange={(v) => setIndentSpace(typeof v === "number" ? v : 2)}
							title="缩进空格（0 = 压缩）"
							style={{width: 64}}
						/>
						<Button icon={<VerticalAlignMiddleOutlined />} onClick={applyFormat}>
							格式化
						</Button>
					</Space.Compact>
					<Button icon={<CopyOutlined />} onClick={() => void handleCopy()}>
						复制
					</Button>
					{!paged && <Button icon={<DownloadOutlined />} onClick={handleExport}>
						导出
					</Button>}
				</Space>
			</Flex>
			{scriptSource !== undefined && <Suspense fallback={<span>正在加载脚本编辑器…</span>}>
				<ScriptDialog source={scriptSource} onClose={() => setScriptSource(undefined)}
					onCreate={async text => {await onCreate(text); setScriptSource(undefined);}}
					onApply={text => {
						if (scriptSource !== getContentFromEditor()) {
							message.warning("原文档已变化，请新建文档或重新运行");
							return;
						}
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
