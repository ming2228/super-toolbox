import {useEffect, useState} from "react";
import {Alert, App, Button, Flex, Input, Segmented, Spin, Typography} from "antd";
import {copyToClipboard} from "../../utils/utils.ts";
import {saveDownload} from "../../utils/saveDownload.ts";
import {errorText} from "./ResultPanel";

type Preview = {source: string; svg: string; url: string} | {source: string; error: string};

export function FormulaResult({text, name}: {text: string; name: string}) {
	const {message} = App.useApp();
	const [source, setSource] = useState(text);
	const [preview, setPreview] = useState<Preview>();
	const [raw, setRaw] = useState(false);
	const [busy, setBusy] = useState(false);
	const value = raw ? text : source;
	const current = preview?.source === source ? preview : undefined;
	const image = current && "svg" in current ? current : undefined;

	useEffect(() => {
		let cancelled = false;
		const timer = window.setTimeout(async () => {
			try {
				const {renderFormula} = await import("./formula");
				if (cancelled) return;
				const {svg} = renderFormula(source);
				setPreview({source, svg, url: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg)});
			} catch (e) {
				if (!cancelled) setPreview({source, error: errorText(e)});
			}
		}, 180);
		return () => { cancelled = true; window.clearTimeout(timer); };
	}, [source]);

	async function download(format: "tex" | "svg" | "png") {
		if (busy || (format !== "tex" && !image)) return;
		setBusy(true);
		try {
			const blob = format === "tex" ? new Blob([value], {type: "application/x-tex;charset=utf-8"})
				: format === "svg" ? new Blob([image!.svg], {type: "image/svg+xml;charset=utf-8"})
				: await (await import("./formula")).rasterizeFormula(image!.url);
			await saveDownload(blob, name + "." + format);
		} catch (e) {
			message.error(errorText(e));
		} finally {
			setBusy(false);
		}
	}

	return <Flex vertical gap={12}>
		<Flex gap={8} wrap justify="space-between">
			<Segmented options={["公式预览", "原始结果"]} value={raw ? "原始结果" : "公式预览"}
				onChange={v => setRaw(v === "原始结果")} />
			<Button disabled={!value} onClick={() => {
				void copyToClipboard(value).then(() => message.success("已复制")).catch(e => message.error(errorText(e)));
			}}>{raw ? "复制原文" : "复制 LaTeX"}</Button>
		</Flex>
		{raw ? <Input.TextArea aria-label="原始结果" readOnly rows={10} value={text} /> : <>
			{current && "error" in current
				? <Alert type="warning" showIcon title="无法预览，请检查 LaTeX 源码" description={current.error} />
				: <div style={{background: "#fff", borderRadius: 6, minHeight: 134, maxHeight: "38vh",
					padding: 20, display: "flex", overflow: "auto"}}>
					{image ? <img alt="公式预览" style={{margin: "auto", flexShrink: 0}} src={image.url} />
						: <Spin style={{margin: "auto"}} />}
				</div>}
			<Flex align="center" justify="space-between">
				<Typography.Text strong>LaTeX 源码</Typography.Text>
				<Button type="link" size="small" disabled={source === text} onClick={() => setSource(text)}>恢复原文</Button>
			</Flex>
			<Input.TextArea aria-label="LaTeX 源码" spellCheck={false} autoSize={{minRows: 4, maxRows: 12}}
				style={{fontFamily: "monospace"}} value={source} onChange={e => setSource(e.target.value)} />
		</>}
		<Flex gap={8} wrap>
			<Button disabled={!value || busy} onClick={() => void download("tex")}>导出 TEX</Button>
			{!raw && <>
				<Button disabled={!image || busy} onClick={() => void download("svg")}>导出 SVG</Button>
				<Button disabled={!image || busy} onClick={() => void download("png")}>导出 PNG</Button>
			</>}
		</Flex>
	</Flex>;
}
