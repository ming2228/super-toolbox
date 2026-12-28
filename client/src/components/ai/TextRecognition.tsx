import {lazy, Suspense, useState} from "react";
import {App, Button, Flex, Input, Segmented, Spin, Typography} from "antd";
import {canUseLocalExports} from "../../http/apiBase";
import {copyToClipboard} from "../../utils/utils";
import {saveDownload} from "../../utils/saveDownload";
import {useJsonExportImport} from "../../utils/useJsonExportImport";
import {errorText} from "./ResultPanel";
import {sealData, tidy} from "./ocrDocument";

const DocumentPreview = lazy(() => import("./DocumentPreview"));

export function TextRecognition({mode, raw, draft, edit, name, translate, all}: {
	mode: "text" | "markdown" | "seal"; raw: string; draft: string; edit: (v: string) => void;
	name: string; translate: (v: string) => void; all?: {name: string; text: string};
}) {
	const {message} = App.useApp();
	const openEditor = useJsonExportImport();
	const md = mode === "markdown", seal = mode === "seal";
	const options = md ? ["预览", "Markdown 源码"] : seal ? ["印章文字", "JSON"] : ["编辑文本"];
	const [view, change] = useState(options[0]);
	const original = view === "原始结果";
	const fields = seal ? sealData(draft) : undefined;
	const json = JSON.stringify(fields, null, 2);
	const value = original ? raw : view === "JSON" ? json : draft;
	const ext = md ? "md" : "txt";
	const [busy, setBusy] = useState(false);
	async function save(type: string, content: string, file = name, editor = false) {
		setBusy(true);
		try {
			const blob = new Blob([content], {type: type === "json" ? "application/json" : "text/plain;charset=utf-8"});
			await (editor ? openEditor : saveDownload)(blob, file + "." + type);
		} catch (e) {
			message.error(errorText(e));
		} finally {
			setBusy(false);
		}
	}
	return <>
		<Segmented options={[...options, "原始结果"]} value={view} onChange={change} />
		<Flex wrap gap={6}>
			<Button disabled={!draft} onClick={() => translate(original ? raw : draft)}>转到翻译</Button>
			<Button onClick={() => void copyToClipboard(value).then(() => message.success("已复制")).catch(e => message.error(errorText(e)))}>复制</Button>
			{original ? <Button onClick={() => save("txt", raw)}>导出原文</Button> : <>
				<Button disabled={busy} onClick={() => save(ext, draft)}>导出 {ext.toUpperCase()}</Button>
				{all && <Button disabled={busy} onClick={() => save(ext, all.text, all.name)}>导出全部页</Button>}
				{seal && <Button disabled={busy} onClick={() => save("json", json)}>导出 JSON</Button>}
				{seal && canUseLocalExports() && <Button disabled={busy} onClick={() => save("json", json, name, true)}>导入 JSON 编辑器</Button>}
				{mode === "text" && <Button disabled={draft === tidy(draft)} onClick={() => edit(tidy(draft))}>整理空行和首尾空格</Button>}
			</>}
		</Flex>
		{fields && view === "印章文字" && <Flex wrap gap={12}>
			{Object.entries(fields).filter(([k,v]) => k !== "文字" && v).map(([k,v]) => <span key={k}>{k} · {v}</span>)}
			<Typography.Text type="secondary">字段按文字匹配，请对照左侧原图核实，无法鉴定真伪。</Typography.Text>
		</Flex>}
		{view === "预览" ? <Suspense fallback={<Spin />}><DocumentPreview text={draft} /></Suspense> :
			<Input.TextArea aria-label={view} readOnly={original || view === "JSON"} value={value}
				onChange={e => edit(e.target.value)} rows={14} />}
		<Typography.Text type="secondary">{[...value].length} 字符 · {value.split("\n").length} 行</Typography.Text>
	</>;
}
