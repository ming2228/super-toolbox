import {forwardRef, useEffect, useImperativeHandle, useRef, useState} from "react";
import {Alert, Button, Flex, Segmented, Space, Typography, message} from "antd";
import {
	CopyOutlined,
	DownloadOutlined,
	ShrinkOutlined,
	VerticalAlignMiddleOutlined
} from "@ant-design/icons";
import JSONEditor from "jsoneditor";
import type {JSONEditorMode} from "jsoneditor";
import "jsoneditor/dist/jsoneditor.css";
import {
	downloadJsonFile,
	formatJson,
	isLargeJson,
	minifyJson,
	validateJson
} from "../../utils/jsonFile.ts";
import {JSON_PREVIEW_INLINE_LIMIT, parseJsonImportAsync} from "../../utils/jsonFormatAsync.ts";

export interface JsonEditorPanelHandle {
	getContent: () => string;
	setContent: (content: string) => void;
}

interface Props {
	fileId: string;
	fileName: string;
	initialContent: string;
	initialMode?: JSONEditorMode;
	onChange?: (content: string, options?: {immediate?: boolean}) => void;
}

const JsonEditorPanel = forwardRef<JsonEditorPanelHandle, Props>(function JsonEditorPanel(
	{fileId, fileName, initialContent, initialMode, onChange},
	ref
) {
	const containerRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<JSONEditor | null>(null);
	const [mode, setMode] = useState<JSONEditorMode>(
		initialMode ?? (isLargeJson(initialContent) ? "code" : "tree")
	);
	const [validationError, setValidationError] = useState("");

	const getContentFromEditor = (): string => {
		const editor = editorRef.current;
		if (!editor) return "";
		try {
			if (editor.getMode() === "code" || editor.getMode() === "text") {
				return editor.getText();
			}
			return JSON.stringify(editor.get(), null, 2);
		} catch {
			return editor.getText();
		}
	};

	const setContentInEditor = (content: string) => {
		const editor = editorRef.current;
		if (!editor) return;
		try {
			editor.set(JSON.parse(content));
		} catch {
			editor.setText(content);
		}
	};

	/** Put exact text into the editor. `editor.set(obj)` re-pretty-prints in code mode (undoes minify). */
	const setExactTextInEditor = (content: string) => {
		const editor = editorRef.current;
		if (!editor) return;
		const currentMode = editor.getMode();
		if (currentMode !== "code" && currentMode !== "text") {
			editor.setMode("code");
			setMode("code");
		}
		editor.setText(content);
	};

	useImperativeHandle(ref, () => ({
		getContent: getContentFromEditor,
		setContent: setContentInEditor
	}));

	useEffect(() => {
		if (!containerRef.current) return;
		const startMode = initialMode ?? (isLargeJson(initialContent) ? "code" : "tree");
		setMode(startMode);
		const editor = new JSONEditor(containerRef.current, {
			mode: startMode,
			modes: ["tree", "code"],
			onChangeText: (text) => {
				setValidationError("");
				onChange?.(text);
			},
			onChangeJSON: () => {
				setValidationError("");
				onChange?.(editor.getText());
			},
			onValidationError: (errors) => {
				if (errors.length > 0) {
					setValidationError(
						errors
							.map((e) => ("message" in e && e.message ? String(e.message) : String(e)))
							.join("; ")
					);
				}
			}
		});
		try {
			// Prefer setText so saved minify/format whitespace is preserved (set() re-prettifies in code mode).
			editor.setText(initialContent);
		} catch {
			try {
				editor.set(JSON.parse(initialContent));
			} catch {
				editor.setText(initialContent);
			}
		}
		editorRef.current = editor;
		return () => {
			editor.destroy();
			editorRef.current = null;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- recreate when file changes
	}, [fileId]);

	const switchMode = (next: JSONEditorMode) => {
		setMode(next);
		editorRef.current?.setMode(next);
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

	const applyTransform = (fn: (s: string) => string) => {
		try {
			const next = fn(getContentFromEditor());
			setExactTextInEditor(next);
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
						onChange={(v) => switchMode(v as JSONEditorMode)}
						options={[
							{label: "树形", value: "tree"},
							{label: "文本", value: "code"}
						]}
					/>
					<Button onClick={() => void runValidate()}>校验</Button>
					<Button icon={<VerticalAlignMiddleOutlined />} onClick={() => applyTransform(formatJson)}>
						格式化
					</Button>
					<Button icon={<ShrinkOutlined />} onClick={() => applyTransform(minifyJson)}>
						压缩
					</Button>
					<Button icon={<CopyOutlined />} onClick={() => void handleCopy()}>
						复制
					</Button>
					<Button icon={<DownloadOutlined />} onClick={handleExport}>
						导出
					</Button>
				</Space>
			</Flex>
			{validationError && <Alert type="error" showIcon message={validationError} />}
			<div ref={containerRef} className="json-editor-container flex-1" />
		</Flex>
	);
});

export default JsonEditorPanel;
