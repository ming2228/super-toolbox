import {useEffect, useLayoutEffect, useRef, useState, type RefObject} from "react";
import {CloseOutlined, CopyOutlined, LoadingOutlined, RedoOutlined, ScanOutlined} from "@ant-design/icons";
import {request} from "./api";
import {mergeLineBreaks, recognizeCapture, type OcrCache, type OcrLine} from "./ocr";

type Props = {canvas:RefObject<HTMLCanvasElement|null>; cache:OcrCache; close:() => void; discard:() => void};
const rawText = (lines:readonly OcrLine[]) => lines.map(row => row.text).join("\n");

export function CaptureOcr({canvas,cache,close,discard}:Props) {
	const dialog = useRef<HTMLDialogElement>(null);
	const preview = useRef<HTMLCanvasElement>(null);
	const highlight = useRef<HTMLElement>(null);
	const [attempt,retry] = useState(0);
	const [progress,setProgress] = useState("");
	const [error,setError] = useState("");
	const [lines,setLines] = useState(cache.lines);
	const [active,hover] = useState<OcrLine>();
	const [text,setText] = useState(() => rawText(cache.lines ?? []));
	const [original,setOriginal] = useState<string>();
	const [feedback,setFeedback] = useState("");
	const [copying,setCopying] = useState(false);

	useLayoutEffect(() => {
		const modal = dialog.current!;
		modal.showModal();
		return () => modal.close();
	},[]);

	// The editor draws the annotated screenshot in a layout effect. Read it after
	// that draw, including when the pin menu opens this dialog on the first render.
	useEffect(() => {
		const source = canvas.current!, view = preview.current!;
		const {width,height} = source;
		const scale = Math.min(1,960/width,Math.sqrt(4_000_000/(width*height)));
		view.width = Math.max(1,Math.round(width*scale));
		view.height = Math.max(1,Math.round(height*scale));
		view.getContext("2d")!.drawImage(source,0,0,view.width,view.height);
	},[canvas]);

	useEffect(() => {
		if (cache.lines) return;
		const controller = new AbortController();
		const {signal} = controller;
		setError("");
		setLines(undefined);
		void recognizeCapture(canvas.current!,signal,setProgress).then(result => {
			if (signal.aborted) return;
			if (result.length) cache.lines = result;
			setText(rawText(result));
			setLines(result);
		}).catch(e => {
			if (!signal.aborted) setError(e instanceof Error ? e.message : String(e));
		});
		return () => controller.abort();
	},[attempt,canvas,cache]);

	useLayoutEffect(() => {
		highlight.current?.scrollIntoView({block:"nearest",inline:"nearest"});
	},[active]);

	async function copy() {
		setCopying(true);
		setFeedback("");
		try {
			await request("copyText",{text});
			setFeedback("已复制");
		} catch (e) {
			setFeedback(e instanceof Error ? e.message : "复制失败");
		} finally {
			setCopying(false);
		}
	}
	function merge() {
		setFeedback("");
		hover(undefined);
		setText(original ?? mergeLineBreaks(text));
		setOriginal(original === undefined ? text : undefined);
	}
	const source = canvas.current;
	const ready = !!lines?.length;
	const mapped = ready && text.split("\n").length === lines.length;
	return <dialog className="shot-ocr" ref={dialog} role="dialog" aria-label="提取文字"
		onCancel={e => { e.preventDefault(); close(); }} onPointerDown={e => e.stopPropagation()}>
		<header className="shot-bar">
			<ScanOutlined /><strong>提取文字</strong>
			<span>本机识别{ready && ` · ${lines.length} 行`}</span>
			<button aria-label="关闭文字识别" title="返回截图 (Esc)" onClick={close}><CloseOutlined /></button>
		</header>
		<div className="shot-ocr-body">
			<div className="shot-ocr-preview">
				<div style={{maxWidth:source?.width}}>
					<canvas ref={preview}/>
					{active && source && <i ref={highlight} style={{
						left:active.x/source.width*100+"%",top:active.y/source.height*100+"%",
						width:active.width/source.width*100+"%",height:active.height/source.height*100+"%"
					}}/>}
				</div>
			</div>
			{ready ? <textarea autoFocus spellCheck={false} aria-label="识别结果" wrap={mapped ? "off" : "soft"}
				value={text} onChange={e => {
					setText(e.target.value);
					setOriginal(undefined);
					setFeedback("");
					hover(undefined);
				}}
				onMouseLeave={() => hover(undefined)} onScroll={() => hover(undefined)}
				onMouseMove={e => {
					const field = e.currentTarget;
					if (!mapped) return;
					const y = e.clientY-field.getBoundingClientRect().top+field.scrollTop-12;
					hover(lines[Math.floor(y/24)]);
				}}/> :
				<div className="shot-ocr-status" role="status">
					{error || lines ? <>
						<strong>{error ? "文字识别失败" : "未识别到文字"}</strong>
						{error && <span>{error}</span>}
						<div className="shot-bar"><button onClick={() => retry(n => n+1)}><RedoOutlined />重试</button></div>
					</> : <>
						<LoadingOutlined />{progress}
						<div className="shot-bar"><button onClick={close}>取消</button></div>
					</>}
				</div>}
		</div>
		<footer className="shot-bar">
			<span role="status">{ready && (feedback || `${text.length} 字符`)}</span>
			<button onClick={close}>返回截图</button>
			<button className="shot-discard" title="放弃当前截图并关闭" onClick={discard}>关闭截图</button>
			<button onClick={merge} disabled={!ready || copying || (original === undefined && !text.includes("\n"))}>
				{original === undefined ? "合并换行" : "恢复换行"}
			</button>
			<button className="shot-primary" disabled={!ready || copying || !text.trim()} onClick={copy}><CopyOutlined />复制全部</button>
		</footer>
	</dialog>;
}
