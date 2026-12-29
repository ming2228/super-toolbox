import {useContext, useEffect, useRef, useState} from "react";
import {Alert, App, Button, Flex, Image, InputNumber, Select, Typography, Upload} from "antd";
import {AiCaptureContext} from "./captureBridge";
import {request} from "../capture/api";
import {InboxOutlined, ScanOutlined} from "@ant-design/icons";
import {infer, manageAi, type OcrMode} from "../../http/ai";
import {openSource, type Source} from "./document";
import {errorText} from "./ResultPanel";
import type {ToolProps} from "./TranslateTool";
import {TablePreview} from "./TablePreview";
import {asMarkdown} from "./ocrDocument";
import {TextRecognition} from "./TextRecognition";
import {FormulaResult} from "./FormulaResult";
import {SpotImage, SpotResult} from "./Spotting.tsx";

const modes: Record<OcrMode, string> = {
	text: "提取文字", markdown: "文档转 Markdown", table: "表格识别", formula: "公式识别",
	chart: "图表识别", seal: "印章识别", spotting: "文字定位",
};

export function OcrTool({models, blocked, running, cancel, cancelling, run, manage, active, translate}: ToolProps & {
	active: boolean; translate: (text: string) => void;
}) {
	const [mode, setMode] = useState<OcrMode>("text");
	const {message} = App.useApp();
	const inbox = useContext(AiCaptureContext);
	const [file, setFile] = useState<Source>();
	const [rendered, setRendered] = useState<{source: Source; page: number; data: Blob; url: string}>();
	const [start, setStart] = useState(1);
	const [end, setEnd] = useState(1);
	const [loading, setLoading] = useState(false);
	const [current, setCurrent] = useState(0);
	const [pages, setPages] = useState<{page: number; raw: string; draft: string}[]>([]);
	const [index, setIndex] = useState(0);
	const [selected, select] = useState(-1);
	const [wide, setWide] = useState(false);
	const page = pages[index]?.page ?? start;
	const preview = rendered && rendered.source === file && rendered.page === page ? rendered.url : "";
	useEffect(() => {
		if (!wide || !active) return;
		const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setWide(false); };
		window.addEventListener("keydown", escape);
		return () => window.removeEventListener("keydown", escape);
	}, [wide, active]);
	const [detail, setDetail] = useState("");
	const [error, setError] = useState("");
	const stop = useRef(false);
	const ready = models.some(m => m.id === "ocr" && m.installed);
	const disabled = running("ocr") || loading;

	function reset() {
		setPages([]);
		setIndex(0);
		select(-1);
		setWide(false);
		setDetail("");
		setError("");
	}
	async function open(input: File) {
		if (disabled) return;
		setLoading(true);
		setError("");
		try {
			const source = await openSource(input);
			setFile(source);
			setStart(1);
			setEnd(source.pages);
			reset();
		} catch (e) {
			setError("无法打开文件 · " + errorText(e));
		} finally {
			setLoading(false);
		}
	}

	useEffect(() => () => file?.close(), [file]);
	function acceptCapture() {
		if (inbox.file && !disabled) {
			void open(inbox.file);
			inbox.clear();
		}
	}
	useEffect(() => {
		if (active && !file && !disabled && inbox.file) acceptCapture();
	}, [active, file, disabled, inbox.file]);
	useEffect(() => {
		let cancelled = false;
		let url = "";
		setRendered(undefined);
		if (file) {
			void file.render(page).then(data => {
				if (!cancelled) {
					url = URL.createObjectURL(data);
					setRendered({source:file,page,data,url});
				}
			}).catch(e => {
				if (!cancelled) setError(errorText(e));
			});
		}
		return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
	}, [file, page]);
	useEffect(() => {
		if (!active || disabled) return;
		function paste(event: ClipboardEvent) {
			const image = Array.from(event.clipboardData?.files ?? []).find(item => item.type.startsWith("image/"));
			if (image) {
				event.preventDefault();
				void open(image);
			}
		}
		window.addEventListener("paste", paste);
		return () => window.removeEventListener("paste", paste);
	}, [active, disabled]);

	function recognize() {
		if (!file || disabled || blocked("ocr") || !preview) return;
		reset();
		stop.current = false;
		run("ocr", async (signal, requestId) => {
			const batchId = start < end ? requestId : undefined;
			try {
				for (let i = start; i <= end && !stop.current && !signal.aborted; i++) {
					setCurrent(i);
					if (batchId) await manageAi({action: "beginBatch", id: "ocr", batchId});
					if (signal.aborted) break;
					const image = i === page && rendered ? rendered.data : await file.render(i);
					if (signal.aborted) break;
					const response = await infer({action: "ocr", id: "ocr", requestId, batchId, image,
						mode: mode === "markdown" ? "text" : mode}, signal);
					if (signal.aborted) break;
					const raw = response.text;
					const draft = mode === "markdown" ? asMarkdown(raw) : raw;
					setPages(previous => [...previous, {page: i, raw, draft}]);
					setDetail([response.device, "已处理 " + (i - start + 1) + " / " + (end - start + 1) + " 页"].filter(Boolean).join(" · "));
				}
			} catch (e) {
				if (!signal.aborted) setError(errorText(e));
			} finally {
				setCurrent(0);
				if (batchId) await manageAi({action: "endBatch", id: "ocr", batchId});
			}
		});
	}
	const name = (file?.name.replace(/\.[^.]+$/, "") || "OCR") + "-OCR";
	const spot = {image: preview, text: pages[index]?.raw || "", selected, select};
	const multiple = pages.length > 1;
	return <div className="ai-stack">
		<Flex align="center" wrap gap={8}>
			<Select aria-label="识别模式" value={mode} disabled={disabled} style={{width: 175}}
				options={Object.entries(modes).map(([value, label]) => ({value, label}))}
				onChange={value => { setMode(value); reset(); }} />
			{file && file.pages > 1 && <Flex align="center" gap={6}>
				<InputNumber aria-label="起始页" disabled={disabled} min={1} max={file.pages} precision={0} value={start}
					onChange={n => { if (n) { setStart(n); setEnd(Math.max(n, end)); reset(); } }} />
				至
				<InputNumber aria-label="结束页" disabled={disabled} min={start} max={file.pages} precision={0} value={end}
					onChange={n => { if (n) { setEnd(n); reset(); } }} />
				共 {file.pages} 页
			</Flex>}
			<Button icon={<ScanOutlined />} type="primary" disabled={!ready || disabled || blocked("ocr") || !preview} loading={!!current}
				onClick={recognize}>{current ? "正在识别第 " + current + " 页" : "开始识别"}</Button>
			{running("ocr") && <Button loading={cancelling("ocr")} onClick={() => cancel("ocr")}>取消推理</Button>}
			{current > 0 && current < end && <Button onClick={() => { stop.current = true; }}>本页完成后停止</Button>}
			{window.toolboxCapture && <Button disabled={disabled} onClick={() => {
				void request("start").catch(e => message.error(errorText(e)));
			}}>截图后点 AI</Button>}
		</Flex>
		{inbox.file && file && <Alert type="info" showIcon title="收到新截图" action={<Flex gap={8}>
			<Button disabled={disabled} onClick={acceptCapture}>替换当前文件</Button>
			<Button onClick={inbox.clear}>忽略</Button>
		</Flex>} />}
		{!ready && <Alert title="尚未安装 OCR 模型" type="info" showIcon action={<Button onClick={manage}>管理模型</Button>} />}
		{error && <Alert type="error" showIcon title={error} />}
		<div className={"ai-grid ai-ocr" + (wide ? " ai-ocr-wide" : "")}>
			<div className="ai-panel">
				<Flex align="center" justify="space-between" gap={8}>
					<Typography.Text strong ellipsis={{tooltip: file?.name}}>{file?.name || "原始文件"}</Typography.Text>
					<Button type="text" disabled={disabled || !file} onClick={() => { setFile(undefined); reset(); }}>清空</Button>
				</Flex>
				<Upload.Dragger accept="image/*,.pdf" disabled={disabled} showUploadList={false}
					beforeUpload={f => { void open(f); return false; }}>
					<InboxOutlined style={{fontSize: 28, color: "#4096ff"}} />
					<div>{loading ? "正在读取…" : "点击或拖入图片、PDF，也可粘贴截图"}</div>
				</Upload.Dragger>
				{preview && (mode === "spotting" && spot.text ? <SpotImage {...spot} /> :
					<div className="ai-preview"><Image src={preview} alt={"第 " + page + " 页预览"} /></div>)}
				<Typography.Text type="secondary">仅在开始识别后发送所选页的图像。{mode === "markdown" && "根据识别文本整理标题、列表和表格，请核对版式。"}</Typography.Text>
			</div>
			<div className="ai-panel">
				<Flex align="center" justify="space-between" gap={8} wrap>
					<Typography.Text strong>{modes[mode]}结果</Typography.Text>
					{multiple && <Select aria-label="结果页码" value={index} onChange={i => {
						select(-1); setIndex(i);
					}} options={pages.map(({page}, value) => ({value, label: "第 " + page + " 页"}))} />}
					<Button type="text" onClick={() => setWide(!wide)}>{wide ? "退出全屏" : "全屏查看"}</Button>
				</Flex>
				{!pages.length && <Typography.Text type="secondary">{current ? "正在识别…" : "选择图片或 PDF 后，点击「开始识别」。"}</Typography.Text>}
				{pages.map(({page, raw, draft}, i) => {
					const filename = name + "-第" + page + "页";
					if (mode === "table" || mode === "chart" || mode === "formula") {
						return <div key={page} hidden={i !== index}><div className="ai-stack">
							{mode === "formula" ? <FormulaResult text={raw} name={filename} /> :
								<TablePreview text={raw} name={filename} chart={mode === "chart"} />}
						</div></div>;
					}
					if (i !== index) return null;
					if (mode === "spotting") return <SpotResult key={page} {...spot} name={filename} translate={translate} />;
					return <TextRecognition key={page} mode={mode} raw={raw} draft={draft} translate={translate}
						name={multiple ? filename : name}
						edit={value => setPages(prev => prev.map(p => p.page === page ? {...p, draft: value} : p))}
						all={multiple ? {name, text: pages.map(p => (mode === "markdown" ? "## " : "") +
							"第 " + p.page + " 页\n\n" + p.draft).join("\n\n")} : undefined} />;
				})}
				{detail && <Typography.Text type="secondary">{detail}</Typography.Text>}
			</div>
		</div>
	</div>;
}
