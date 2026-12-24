import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { ConfigProvider, theme } from "antd";
import { WatermarkSettings, type WatermarkOptions } from "../watermark";
import { bounds, clamp, drawCapture, hasEdits, hitTest, initialStyle, translate, type CaptureDocument, type Mark, type Point, type Rect, type Style, type Tool } from "./annotations";
import type { CaptureApi } from "./api";
import { CaptureTools } from "./CaptureTools";
import type { LongViewport } from "./useLongViewport";

type Props = {
	api: CaptureApi;
	source: HTMLCanvasElement;
	lockCrop?: (locked: boolean) => void;
	pin?: {document: CaptureDocument; exit: (document?: CaptureDocument) => Promise<void>};
	area: Rect;
	long: boolean;
	longView?: LongViewport;
	moving: boolean;
	report: (message:string) => void;
};
type Drag = {start:Point; initial: Mark; index:number};

export function CaptureEditor({api,source,area,long,longView,moving,report,lockCrop,pin}:Props) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const [tool,choose] = useState<Tool>("move");
	const [selected,select] = useState(-1);
	const [marks,setMarks] = useState<Mark[]>(pin?.document.marks ?? []);
	const undoStack = useRef<Mark[][]>([]);
	const redoStack = useRef<Mark[][]>([]);
	const [drag,setDrag] = useState<Drag>();
	const [pan,setPan] = useState<{pointer:number;offset:Point}>();
	const [space,setSpace] = useState(false);
	const [draft,setDraft] = useState<Mark>();
	const [text,setText] = useState<Mark>();
	const [busy,setBusy] = useState(false);
	const finishing = useRef(false);
	const [showWatermark,show] = useState(false);
	const {preferences:prefs} = api;
	const [styles,setStyles] = useState(prefs.remember ? prefs.tools : {});
	const [watermark,setWatermark] = useState<WatermarkOptions>(
		pin?.document.watermark ?? (prefs.autoMark ? prefs.watermark : {...prefs.watermark,mode:"off"}));
	const edited = hasEdits(marks,undoStack.current,redoStack.current);
	useLayoutEffect(() => lockCrop?.(edited),[edited,lockCrop]);
	const active = marks[selected];
	const setting = active?.kind ?? tool;
	const raw = styles[setting];
	const toolStyle = styles[tool];
	const style = initialStyle(active ?? (typeof raw === "object" && raw ? raw as Record<string,unknown> : {}));
	const savedWatermark = useRef(prefs.watermark);
	const [outline,setOutline] = useState<Rect>();

	useLayoutEffect(() => {
		const ctx = canvas.current!.getContext("2d")!;
		const preview = !draft || !drag ? marks : drag.index === -1 ? [...marks,draft] : marks.with(drag.index,draft);
		drawCapture(ctx,{source,marks:preview,watermark});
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
		if (!pin && prefs.remember) api.persist(nextStyles,savedWatermark.current);
	}
	async function finish(action:"pin"|"copy"|"save"|"cancel") {
		if (finishing.current || !canvas.current || (action !== "cancel" && (drag || pan || text || moving))) return;
		finishing.current = true;
		setBusy(true);
		report("");
		try {
			if (action === "cancel") {
				if (pin) await pin.exit();
				else api.cancel();
			}
			else if (action === "pin") {
				const document = {source,marks,watermark};
				if (pin) await pin.exit(document);
				else await api.pin(document);
			} else if (await api.exportImage(canvas.current,action) && !pin) api.cancel();
			else {
				finishing.current = false;
				setBusy(false);
			}
		} catch (e) {
			finishing.current = false;
			setBusy(false);
			report(String(e));
		}
	}

	useEffect(() => {
		function key(e:KeyboardEvent) {
			if (e.defaultPrevented || e.isComposing) return;
			if (e.key === "Enter" && (busy || e.repeat) && !text && !showWatermark) {
				e.preventDefault();
				return;
			}
			if (busy) return;
			if (e.key === "Escape") {
				e.preventDefault();
				if (e.repeat) return;
				if (text) setText(undefined);
				else if (showWatermark) show(false);
				else void finish("cancel");
				return;
			}
			if (text || showWatermark || (e.target as HTMLElement)?.closest?.("input,textarea,select,[contenteditable=true]")) return;
			if (drag || pan || moving) {
				if (drag && e.key.startsWith("Arrow")) e.preventDefault();
				return;
			}
			const mod = e.ctrlKey || e.metaKey;
			if (longView && e.code === "Space" && !mod && !e.altKey) setSpace(true);
			else if (mod && e.key.toLowerCase() === "z") history(e.shiftKey);
			else if (mod && e.key.toLowerCase() === "y") history(true);
			else if (e.key === "Delete" || e.key === "Backspace") remove();
			else if (mod && e.key.toLowerCase() === "s") void finish("save");
			else if (e.key === "Enter") void finish(pin ? "pin" : "copy");
			else if (mod && e.key.toLowerCase() === "c") {
				if (!pin) void finish("copy");
			} else if (active && e.key.startsWith("Arrow")) {
				const step = e.shiftKey ? 10 : 1;
				replace(selected,translate(active,e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0,
					e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0));
			} else return;
			e.preventDefault();
		}
		window.addEventListener("keydown",key,true);
		return () => window.removeEventListener("keydown",key,true);
	});

	const canPan = !!longView;
	useEffect(() => {
		if (!canPan) return;
		function release(e:KeyboardEvent) {
			if (e.code === "Space") setSpace(false);
		}
		function blur() {
			setSpace(false);
			setPan(undefined);
		}
		window.addEventListener("keyup",release,true);
		window.addEventListener("blur",blur);
		return () => {
			window.removeEventListener("keyup",release,true);
			window.removeEventListener("blur",blur);
		};
	},[canPan]);

	function point(e:PointerEvent<HTMLCanvasElement>) {
		const r = e.currentTarget.getBoundingClientRect();
		return {x:clamp(Math.round((e.clientX-r.left)*source.width/r.width),0,source.width),
			y:clamp(Math.round((e.clientY-r.top)*source.height/r.height),0,source.height)};
	}
	function start(e:PointerEvent<HTMLCanvasElement>) {
		if (e.button !== 0 || busy || drag || pan) return;
		const p = point(e);
		if (longView && space) {
			startPan(e);
			return;
		}
		if (tool === "move") {
			const index = marks.findLastIndex(m => hitTest(m,p,e.currentTarget.getContext("2d")!));
			select(index);
			if (index < 0) {
				if (longView) startPan(e);
				return; // ordinary screenshots bubble to move the crop
			}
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
	function startPan(e:PointerEvent<HTMLCanvasElement>) {
		e.stopPropagation();
		e.currentTarget.setPointerCapture(e.pointerId);
		setPan({pointer:e.pointerId,offset:{x:e.clientX-area.x,y:e.clientY-area.y}});
	}
	function move(e:PointerEvent<HTMLCanvasElement>) {
		if (pan?.pointer === e.pointerId) longView?.pan(e.clientX-pan.offset.x,e.clientY-pan.offset.y);
		else if (drag) setDraft(preview(e));
	}
	function preview(e:PointerEvent<HTMLCanvasElement>) {
		if (!drag) return;
		const {start,initial,index} = drag, p = point(e);
		if (index >= 0) return translate(initial,p.x-start.x,p.y-start.y);
		const free = initial.kind === "pen" || initial.kind === "mosaic";
		return {...initial,points:free ? [...(draft ?? initial).points,p] : [start,p]};
	}
	function end(e:PointerEvent<HTMLCanvasElement>) {
		if (pan?.pointer === e.pointerId) {
			move(e);
			setPan(undefined);
			return;
		}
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
	const cursor = pan ? "grabbing" : longView && (space || tool === "move") ? "grab" :
		tool === "move" ? long || edited ? "default" : "move" : tool === "text" ? "text" : "crosshair";
	return <>
		<canvas ref={canvas} width={source.width} height={source.height} style={{cursor}}
			onPointerDown={start} onPointerMove={move} onPointerUp={end}
			onPointerCancel={() => {setPan(undefined); setDrag(undefined); setDraft(undefined);}}
			onDoubleClick={() => { if (!pin && !space && tool === "move" && !active) void finish("copy"); }} />
		{outline && <div className="shot-outline" style={{
			left:outline.x*area.width/source.width,top:outline.y*area.height/source.height,
			width:outline.width*area.width/source.width,height:outline.height*area.height/source.height
		}} />}
		{!drag && !moving && <div className="shot-controls" style={{...position,
			left:longView ? "50%" : clamp(area.x+area.width/2,Math.min(330,innerWidth/2),Math.max(innerWidth-330,innerWidth/2)),
			flexDirection:below ? "column" : "column-reverse"}} onPointerDown={e => e.stopPropagation()}>
			<CaptureTools tool={tool} choose={t => { choose(t); select(-1); }} options={style} update={update}
				setting={setting} remove={active ? remove : undefined} undo={undoStack.current.length ? () => history(false) : undefined}
				redo={redoStack.current.length ? () => history(true) : undefined} watermark={() => show(true)}
				active={watermark.mode !== "off"} finish={finish} cancel={() => void finish("cancel")} busy={busy} editingPin={!!pin} fit={longView?.fit} />
		</div>}
		{(text || showWatermark) && <div className="shot-modal" onPointerDown={e => e.stopPropagation()}>
			<section>
				{text ? <>
					<strong>添加文字</strong>
					<textarea autoFocus placeholder="输入文字，Ctrl / ⌘ + Enter 确定" value={text.text ?? ""}
						onChange={e => setText({...text,text:e.target.value})}
						onKeyDown={e => {
							if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
								e.preventDefault();
								if (!e.repeat) addText();
							}
						}} />
					<div className="shot-bar">
						<button onClick={() => setText(undefined)}>取消</button>
						<button className="shot-primary" onClick={addText}>添加</button>
					</div>
				</> : <>
					<ConfigProvider theme={{algorithm:theme.defaultAlgorithm}}><WatermarkSettings value={watermark} onChange={value => {
						setWatermark(value);
						savedWatermark.current = value;
						if (!pin) api.persist(prefs.remember ? styles : prefs.tools,value);
					}} /></ConfigProvider>
					<div className="shot-bar"><button className="shot-primary" onClick={() => show(false)}>完成</button></div>
				</>}
			</section>
		</div>}
	</>;
}
