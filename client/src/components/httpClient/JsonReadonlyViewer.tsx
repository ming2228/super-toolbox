import {exactJson} from "../../utils/exactJson.ts";
import {useEffect, useRef, useState} from "react";
import {Button, Flex, InputNumber, Segmented, Space, message} from "antd";
import {VerticalAlignMiddleOutlined} from "@ant-design/icons";
import {Mode, createJSONEditor, isTextContent, type JsonEditor} from "vanilla-jsoneditor-cn";
import "vanilla-jsoneditor-cn/themes/jse-theme-dark.css";
import {formatJson, isLargeJson} from "../../utils/jsonFile.ts";

type ViewMode = "tree" | "text";

function startMode(text: string): ViewMode {
	if (isLargeJson(text) || !text.trim().includes("\n")) return "text";
	return "tree";
}

function editorText(editor: JsonEditor | null): string {
	if (!editor) return "";
	try {
		const content = editor.get();
		if (isTextContent(content)) return content.text;
		return exactJson.stringify(content.json, null, 2) ?? "";
	} catch {
		return "";
	}
}

export function JsonReadonlyViewer({text}: {text: string}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<JsonEditor | null>(null);
	const [mode, setMode] = useState<ViewMode>(() => startMode(text));
	const [indentSpace, setIndentSpace] = useState(2);

	useEffect(() => {
		if (!containerRef.current) return;
		const next = startMode(text);
		setMode(next);
		const editor = createJSONEditor({
			target: containerRef.current,
			props: {
				parser: exactJson,
				content: {text},
				mode: next === "text" ? Mode.text : Mode.tree,
				readOnly: true,
				mainMenuBar: false,
				navigationBar: true,
				statusBar: true,
				askToFormat: false,
				onRenderContextMenu: () => []
			}
		});
		editorRef.current = editor;
		return () => {
			void editor.destroy();
			editorRef.current = null;
		};
	}, [text]);

	const switchMode = (next: ViewMode) => {
		setMode(next);
		editorRef.current?.updateProps({
			mode: next === "text" ? Mode.text : Mode.tree,
			readOnly: true
		});
	};

	const applyFormat = () => {
		try {
			const next = formatJson(editorText(editorRef.current) || text, indentSpace);
			editorRef.current?.set({text: next});
			if (mode !== "text") {
				setMode("text");
				editorRef.current?.updateProps({mode: Mode.text, readOnly: true});
			}
		} catch (e) {
			message.error(e instanceof Error ? e.message : "格式化失败");
		}
	};

	return (
		<Flex vertical className="http-client-json-viewer" gap={8}>
			<Flex align="center" wrap="wrap" gap={8}>
				<Segmented
					value={mode}
					onChange={(v) => switchMode(v as ViewMode)}
					options={[
						{label: "树形", value: "tree"},
						{label: "文本", value: "text"}
					]}
				/>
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
			</Flex>
			<div ref={containerRef} className="json-editor-container jse-theme-dark flex-1" />
		</Flex>
	);
}
