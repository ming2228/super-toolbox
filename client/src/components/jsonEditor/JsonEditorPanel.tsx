import {forwardRef, useEffect, useImperativeHandle, useRef, useState} from "react";
import {Alert, Button, Flex, InputNumber, Segmented, Space, Typography, message} from "antd";
import {CopyOutlined, DownloadOutlined, VerticalAlignMiddleOutlined} from "@ant-design/icons";
import {
	Mode,
	createJSONEditor,
	type Content,
	type JsonEditor,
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

export type EditorViewMode = "tree" | "text";

type JsonEditorContentErrors = NonNullable<ReturnType<JsonEditor["validate"]>>;
type JsonEditorChangeStatus = {contentErrors?: JsonEditorContentErrors};

export interface JsonEditorPanelHandle {
	getContent: () => string;
	setContent: (content: string) => void;
}

interface Props {
	fileId: string;
	fileName: string;
	initialContent: string;
	initialMode?: EditorViewMode;
	onChange?: (content: string, options?: {immediate?: boolean}) => void;
}

function resolveStartMode(content: string, initialMode?: EditorViewMode): Mode {
	if (initialMode === "text") return Mode.text;
	if (initialMode === "tree") return Mode.tree;
	if (isLargeJson(content) || !content.trim().includes("\n")) return Mode.text;
	return Mode.tree;
}

function contentToText(content: Content): string {
	if (isTextContent(content)) return content.text;
	try {
		return JSON.stringify(content.json, null, 2) ?? "";
	} catch {
		return "";
	}
}

function toTextContent(text: string): Content {
	return {text};
}

const JsonEditorPanel = forwardRef<JsonEditorPanelHandle, Props>(function JsonEditorPanel(
	{fileId, fileName, initialContent, initialMode, onChange},
	ref
) {
	const containerRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<JsonEditor | null>(null);
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;

	const [mode, setMode] = useState<EditorViewMode>(
		resolveStartMode(initialContent, initialMode) === Mode.text ? "text" : "tree"
	);
	const [indentSpace, setIndentSpace] = useState(2);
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

	const setExactTextInEditor = (content: string, preferTextMode = false) => {
		const editor = editorRef.current;
		if (!editor) return;
		if (preferTextMode && mode !== "text") {
			setMode("text");
			editor.updateProps({mode: Mode.text});
		}
		editor.set(toTextContent(content));
	};

	useImperativeHandle(ref, () => ({
		getContent: getContentFromEditor,
		setContent: (content: string) => setExactTextInEditor(content)
	}));

	useEffect(() => {
		if (!containerRef.current) return;
		const startMode = resolveStartMode(initialContent, initialMode);
		setMode(startMode === Mode.text ? "text" : "tree");

		const editor = createJSONEditor({
			target: containerRef.current,
			props: {
				content: toTextContent(initialContent),
				mode: startMode,
				mainMenuBar: true,
				navigationBar: true,
				statusBar: true,
				askToFormat: false,
				onChange: (content: Content, _prev: Content, status: JsonEditorChangeStatus) => {
					setValidationError("");
					const errors = status.contentErrors;
					if (errors) {
						if (isContentParseError(errors)) {
							setValidationError(errors.parseError.message);
						} else if (isContentValidationErrors(errors)) {
							setValidationError(errors.validationErrors.map((e) => e.message).join("; "));
						}
					}
					onChangeRef.current?.(contentToText(content));
				},
				onChangeMode: (next: Mode) => {
					setMode(next === Mode.text ? "text" : "tree");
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

	const switchMode = (next: EditorViewMode) => {
		setMode(next);
		editorRef.current?.updateProps({mode: next === "text" ? Mode.text : Mode.tree});
	};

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

	const handleCopy = async () => {
		const content = getContentFromEditor();
		try {
			await navigator.clipboard.writeText(content);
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
				<Typography.Text strong>{fileName}</Typography.Text>
				<Space wrap>
					<Segmented
						value={mode}
						onChange={(v) => switchMode(v as EditorViewMode)}
						options={[
							{label: "树形", value: "tree"},
							{label: "文本", value: "text"}
						]}
					/>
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
					<Button icon={<DownloadOutlined />} onClick={handleExport}>
						导出
					</Button>
				</Space>
			</Flex>
			{validationError && <Alert type="error" showIcon message={validationError} />}
			<div ref={containerRef} className="json-editor-container jse-theme-dark flex-1" />
		</Flex>
	);
});

export default JsonEditorPanel;
