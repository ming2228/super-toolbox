import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { ConfigProvider, theme } from "antd";
import { drawWatermark, WatermarkSettings, type WatermarkOptions } from "../watermark";
import { bounds, clamp, drawMark, hasEdits, hitTest, initialStyle, translate, type Mark, type Point, type Rect, type Style, type Tool } from "./annotations";
import type { CaptureApi } from "./api";
import { CaptureTools } from "./CaptureTools";

type Props = {
	api: CaptureApi;
	source: HTMLCanvasElement;
	lockCrop: (locked: boolean) => void;
	area: Rect;
	long: boolean;
	moving: boolean;
	report: (message:string) => void;
};
type Drag = {start:Point; initial: Mark; index:number};

export function CaptureEditor({api,source,area,long,moving,report,lockCrop}:Props) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const [tool,choose] = useState<Tool>("move");
	const [selected,select] = useState(-1);
	const [marks,setMarks] = useState<Mark[]>([]);
	const undoStack = useRef<Mark[][]>([]);
	const redoStack = useRef<Mark[][]>([]);
	const [drag,setDrag] = useState<Drag>();
	const [draft,setDraft] = useState<Mark>();
	const [text,setText] = useState<Mark>();
	const [busy,setBusy] = useState(false);
	const [showWatermark,show] = useState(false);
	const {preferences:prefs} = api;
	const [styles,setStyles] = useState(prefs.remember ? prefs.tools : {});
	const [watermark,setWatermark] = useState<WatermarkOptions>(
		prefs.autoMark ? prefs.watermark : {...prefs.watermark,mode:"off"});
	const edited = hasEdits(marks,undoStack.current,redoStack.current);
	useLayoutEffect(() => lockCrop(edited),[edited,lockCrop]);
	const active = marks[selected];
	const setting = active?.kind ?? tool;
	const raw = styles[setting];
	const toolStyle = styles[tool];
	const style = initialStyle(active ?? (typeof raw === "object" && raw ? raw as Record<string,unknown> : {}));
	const savedWatermark = useRef(prefs.watermark);
	const [outline,setOutline] = useState<Rect>();

	useLayoutEffect(() => {
		const ctx = canvas.current!.getContext("2d")!;
		ctx.drawImage(source,0,0);
		marks.forEach((m,i) => drawMark(ctx,drag?.index === i && draft ? draft : m));
		if (draft && drag?.index === -1) drawMark(ctx,draft);
		drawWatermark(ctx,watermark);
		setOutline(active ? bounds(draft ?? active,ctx) : undefined);
	},[source,marks,active,drag,draft,watermark]);

	function commit(next:Mark[],index=-1) {
		undoStack.current.push(marks);
		redoStack.current = [];
		setMarks(next);
		select(index);
	}
	function history(redo:boolean) {
		const next = (redo ? redoStack : undoStack).current.pop();
		if (next) {
			(redo ? undoStack : redoStack).current.push(marks);
			setMarks(next);
			select(-1);
		}
	}
	function replace(index:number,mark:Mark) {
		commit(marks.map((m,i) => i === index ? mark : m),index);
	}
	function remove() {
		if (active) commit(marks.filter((_,i) => i !== selected));
	}
	function update(next: Style) {
		const nextStyles = {...styles,[setting]:next};
		setStyles(nextStyles);
		if (active) replace(selected,{...active,...next});
		if (prefs.remember) api.persist(nextStyles,savedWatermark.current);
	}
	async function finish(action:"pin"|"copy"|"save") {
		if (busy || drag || text || !canvas.current || moving) return;
		setBusy(true);
		report("");
		try {
			if (!await api.finish(canvas.current,action)) setBusy(false);
		} catch (e) {
			setBusy(false);
			report(String(e));
		}
	}

	useEffect(() => {
		function key(e:KeyboardEvent) {
			if (e.defaultPrevented || e.isComposing || busy) return;
			if (e.key === "Escape") {
				if (text) setText(undefined);
				else if (showWatermark) show(false);
				else api.cancel();
				return;
			}
			if (text || showWatermark || drag || moving) {
				if (drag && e.key.startsWith("Arrow")) e.preventDefault();
				return;
			}
			const mod = e.ctrlKey || e.metaKey;
			if (mod && e.key.toLowerCase() === "z") history(e.shiftKey);
			else if (mod && e.key.toLowerCase() === "y") history(true);
			else if (e.key === "Delete" || e.key === "Backspace") remove();
			else if (mod && e.key.toLowerCase() === "s") void finish("save");
			else if (e.key === "Enter" || mod && e.key.toLowerCase() === "c") void finish("copy");
			else if (active && e.key.startsWith("Arrow")) {
				const step = e.shiftKey ? 10 : 1;
				replace(selected,translate(active,e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0,
					e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0));
			} else return;
			e.preventDefault();
		}
		window.addEventListener("keydown",key,true);
		return () => window.removeEventListener("keydown",key,true);
	});

	function point(e:PointerEvent<HTMLCanvasElement>) {
		const r = e.currentTarget.getBoundingClientRect();
		return {x:clamp(Math.round((e.clientX-r.left)*source.width/r.width),0,source.width),
			y:clamp(Math.round((e.clientY-r.top)*source.height/r.height),0,source.height)};
	}
	function start(e:PointerEvent<HTMLCanvasElement>) {
		if (e.button !== 0 || busy || drag) return;
		const p = point(e);
		if (tool === "move") {
			const index = marks.findLastIndex(m => hitTest(m,p,e.currentTarget.getContext("2d")!));
			select(index);
			if (index < 0) return; // bubble to move the crop
			setDrag({index,start:p,initial:marks[index]});
		} else {
			select(-1);
			const mark = {...initialStyle(typeof toolStyle === "object" && toolStyle ? toolStyle as Record<string,unknown> : {}),kind:tool,points:[p]};
			if (tool === "text") {
				e.stopPropagation();
				setText(mark);
				return;
			}
			setDrag({index:-1,start:p,initial:mark});
			setDraft(mark);
		}
		e.currentTarget.setPointerCapture(e.pointerId);
		e.stopPropagation();
	}
	function preview(e:PointerEvent<HTMLCanvasElement>) {
		if (!drag) return;
		const {start,initial,index} = drag, p = point(e);
		if (index >= 0) return translate(initial,p.x-start.x,p.y-start.y);
		const free = initial.kind === "pen" || initial.kind === "mosaic";
		return {...initial,points:free ? [...(draft ?? initial).points,p] : [start,p]};
	}
	function end(e:PointerEvent<HTMLCanvasElement>) {
		const m = preview(e);
		if (!m || !drag) return;
		const p = m.points.at(-1)!;
		if (drag.index < 0) {
			if (m.kind === "pen" || m.kind === "mosaic" || p.x !== drag.start.x || p.y !== drag.start.y) commit([...marks,m]);
		} else if (draft) replace(drag.index,m);
		setDraft(undefined);
		setDrag(undefined);
	}
	function addText() {
		if (text?.text?.trim()) commit([...marks,text]);
		setText(undefined);
	}
	const below = !long && area.y + area.height + 125 < innerHeight;
	const above = !long && !below && area.y > 125;
	const position = below ? {top:area.y+area.height+12} : above ? {bottom:innerHeight-area.y+12} : {bottom:16};
	return <>
		<canvas ref={canvas} width={source.width} height={source.height}
			style={{cursor:tool === "move" ? long || edited ? "default" : "move" : tool === "text" ? "text" : "crosshair"}}
			onPointerDown={start} onPointerMove={e => { if (drag) setDraft(preview(e)); }}
			onPointerUp={end} onPointerCancel={() => {setDrag(undefined); setDraft(undefined);}}
			onDoubleClick={() => { if (tool === "move" && !active) void finish("copy"); }} />
		{outline && <div className="shot-outline" style={{
			left:outline.x*area.width/source.width,top:outline.y*area.height/source.height,
			width:outline.width*area.width/source.width,height:outline.height*area.height/source.height
		}} />}
		{!drag && !moving && <div className="shot-controls" style={{...position,
			left:clamp(area.x+area.width/2,Math.min(330,innerWidth/2),Math.max(innerWidth-330,innerWidth/2)),
			flexDirection:below ? "column" : "column-reverse"}} onPointerDown={e => e.stopPropagation()}>
			<CaptureTools tool={tool} choose={t => { choose(t); select(-1); }} options={style} update={update}
				setting={setting} remove={active ? remove : undefined} undo={undoStack.current.length ? () => history(false) : undefined}
				redo={redoStack.current.length ? () => history(true) : undefined} watermark={() => show(true)}
				active={watermark.mode !== "off"} finish={finish} cancel={api.cancel} busy={busy} />
		</div>}
		{(text || showWatermark) && <div className="shot-modal" onPointerDown={e => e.stopPropagation()}>
			<section>
				{text ? <>
					<strong>添加文字</strong>
					<textarea autoFocus placeholder="输入文字，Ctrl / ⌘ + Enter 确定" value={text.text ?? ""}
						onChange={e => setText({...text,text:e.target.value})}
						onKeyDown={e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) addText(); }} />
					<div className="shot-bar">
						<button onClick={() => setText(undefined)}>取消</button>
						<button className="shot-primary" onClick={addText}>添加</button>
					</div>
				</> : <>
					<ConfigProvider theme={{algorithm:theme.defaultAlgorithm}}><WatermarkSettings value={watermark} onChange={value => {
						setWatermark(value);
						savedWatermark.current = value;
						api.persist(prefs.remember ? styles : prefs.tools,value);
					}} /></ConfigProvider>
					<div className="shot-bar"><button className="shot-primary" onClick={() => show(false)}>完成</button></div>
				</>}
			</section>
		</div>}
	</>;
}
