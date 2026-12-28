import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { ConfigProvider, theme } from "antd";
import { WatermarkSettings, type WatermarkOptions } from "../watermark";
import { bounds, clamp, drawCapture, fitText, hasEdits, hitTest, initialStyle, resizeText, textFont, translate, type CaptureDocument, type Mark, type Point, type Rect, type Style, type TextCorner, type Tool } from "./annotations";
import type { CaptureApi } from "./api";
import { CaptureTools } from "./CaptureTools";
import { CaptureOcr } from "./CaptureOcr";
import { sendToAi, useAiRecipient } from "../ai/captureBridge";
import type { OcrCache } from "./ocr";
import type { LongViewport } from "./useLongViewport";

type Props = {
	api: CaptureApi;
	source: HTMLCanvasElement;
	lockCrop?: (locked: boolean) => void;
	pin?: {document: CaptureDocument; exit: (document?: CaptureDocument) => Promise<void>; ocr:boolean};
	area: Rect;
	long: boolean;
	longView?: LongViewport;
	moving: boolean;
	report: (message:string) => void;
};
type Drag = {start:Point; initial: Mark; index:number; corner?:TextCorner};
type TextEdit = {index:number; mark:Mark; rect:Rect};
const corners: TextCorner[] = ["nw","ne","sw","se"];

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
	const [text,setText] = useState<TextEdit>();
	const input = useRef<HTMLTextAreaElement>(null);
	const [busy,setBusy] = useState(false);
	const finishing = useRef(false);
	const [showWatermark,show] = useState(false);
	const [ocr,setOcr] = useState(!!pin?.ocr);
	const recipient = useAiRecipient();
	const {preferences:prefs} = api;
	const [styles,setStyles] = useState(prefs.remember ? prefs.tools : {});
	const [watermark,setWatermark] = useState<WatermarkOptions>(
		pin?.document.watermark ?? (prefs.autoMark ? prefs.watermark : {...prefs.watermark,mode:"off"}));
	// Cropping, editing marks and changing watermarks replace these inputs. Zoom and pan do not.
	// Keep the pin's original cache intact until the user commits any edits.
	const pinned = pin?.document;
	const ocrCache = useMemo<OcrCache>(() => {
		if (pinned?.source === source && pinned.marks === marks && pinned.watermark === watermark) {
			return pinned.ocrCache ?? {};
		}
		return {};
	},[pinned,source,marks,watermark]);
	const edited = !!text || hasEdits(marks,undoStack.current,redoStack.current);
	useLayoutEffect(() => lockCrop?.(edited),[edited,lockCrop]);
	const active = marks[selected];
	const setting = text ? "text" : active?.kind ?? tool;
	const raw = styles[setting];
	const toolStyle = styles[tool];
	const style = initialStyle(text?.mark ?? active ?? (typeof raw === "object" && raw ? raw as Record<string,unknown> : {}));
	const savedWatermark = useRef(prefs.watermark);
	const [outline,setOutline] = useState<Rect>();

	const editing = text?.index;
	useLayoutEffect(() => {
		const ctx = canvas.current!.getContext("2d")!;
		const preview = editing !== undefined ? marks.filter((_,i) => i !== editing) :
			!draft || !drag ? marks : drag.index === -1 ? [...marks,draft] : marks.with(drag.index,draft);
		drawCapture(ctx,{source,marks:preview,watermark});
		setOutline(active && editing === undefined ? bounds(draft ?? active,ctx) : undefined);
	},[source,marks,active,drag,draft,watermark,editing]);

	useLayoutEffect(() => {
		if (editing === undefined) return;
		input.current?.focus({preventScroll:true});
		const end = input.current?.value.length ?? 0;
		input.current?.setSelectionRange(end,end);
	},[editing]);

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
		const next = mark.kind === "text" ? fitText(mark,canvas.current!.getContext("2d")!) : mark;
		commit(marks.with(index,next),index);
	}
	function remove() {
		if (active) commit(marks.filter((_,i) => i !== selected));
	}
	function update(next: Style) {
		const nextStyles = {...styles,[setting]:next};
		setStyles(nextStyles);
		if (text) editText(text.index,{...text.mark,...next});
		else if (active) replace(selected,{...active,...next});
		if (!pin && prefs.remember) api.persist(nextStyles,savedWatermark.current);
	}
	async function finish(action:"pin"|"copy"|"save"|"cancel"|"ai") {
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
				const document = {source,marks,watermark,ocrCache};
				if (pin) await pin.exit(document);
				else await api.pin(document);
			} else if (action === "ai") {
				await sendToAi(recipient, canvas.current);
				if (pin) {
					finishing.current = false;
					setBusy(false);
					report("已发送到 AI 识别");
				} else api.cancel();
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

	function closeOcr() {
		setOcr(false);
		if (pin?.ocr) void finish("cancel");
	}
	function discardCapture() {
		setOcr(false);
		setBusy(true);
		// Close the entire capture session, including a pin opened for OCR.
		api.cancel();
	}
	useEffect(() => {
		function key(e:KeyboardEvent) {
			if (e.defaultPrevented || e.isComposing) return;
			if (ocr) {
				if (e.key === "Escape") {
					e.preventDefault();
					if (!e.repeat) closeOcr();
				}
				return;
			}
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

	function point(e:PointerEvent) {
		const r = canvas.current!.getBoundingClientRect();
		return {x:clamp(Math.round((e.clientX-r.left)*source.width/r.width),0,source.width),
			y:clamp(Math.round((e.clientY-r.top)*source.height/r.height),0,source.height)};
	}
	function start(e:PointerEvent<HTMLCanvasElement>) {
		if (e.button !== 0 || busy || drag || pan) return;
		if (text) {
			e.stopPropagation();
			applyText();
			return;
		}
		const p = point(e);
		if (longView && space) {
			startPan(e);
			return;
		}
		const index = tool === "move" || tool === "text" ? marks.findLastIndex(m =>
			(tool === "move" || m.kind === "text") && hitTest(m,p,e.currentTarget.getContext("2d")!)) : -1;
		if (index >= 0) {
			select(index);
			setDrag({index,start:p,initial:marks[index]});
		} else if (tool === "move") {
			select(-1);
			if (longView) startPan(e);
			return; // ordinary screenshots bubble to move the crop
		} else {
			select(-1);
			const mark = {...initialStyle(typeof toolStyle === "object" && toolStyle ? toolStyle as Record<string,unknown> : {}),kind:tool,points:[p]};
			if (tool === "text") {
				e.stopPropagation();
				e.preventDefault();
				editText(-1,mark);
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
	function move(e:PointerEvent) {
		if (pan?.pointer === e.pointerId) longView?.pan(e.clientX-pan.offset.x,e.clientY-pan.offset.y);
		else if (drag) setDraft(preview(e));
	}
	function preview(e:PointerEvent) {
		if (!drag) return;
		const {start,initial,index} = drag, p = point(e);
		if (drag.corner) return resizeText(initial,drag.corner,p.x-start.x,p.y-start.y,canvas.current!.getContext("2d")!);
		if (index >= 0) {
			if (p.x === start.x && p.y === start.y) return initial;
			const next = translate(initial,p.x-start.x,p.y-start.y);
			return initial.kind === "text" ? fitText(next,canvas.current!.getContext("2d")!) : next;
		}
		const free = initial.kind === "pen" || initial.kind === "mosaic";
		return {...initial,points:free ? [...(draft ?? initial).points,p] : [start,p]};
	}
	function end(e:PointerEvent) {
		if (pan?.pointer === e.pointerId) {
			move(e);
			setPan(undefined);
			return;
		}
		const m = preview(e);
		if (!m || !drag) return;
		const p = m.points.at(-1)!;
		if (drag.index < 0) {
			if (m.kind === "pen" || m.kind === "mosaic" || p.x !== drag.start.x || p.y !== drag.start.y) commit([...marks,m],marks.length);
		} else if (m !== drag.initial) replace(drag.index,m);
		setDraft(undefined);
		setDrag(undefined);
	}
	function editText(index:number,mark:Mark) {
		const ctx = canvas.current!.getContext("2d")!;
		const fitted = fitText(mark,ctx);
		setText({index,mark:fitted,rect:bounds(fitted,ctx)});
	}
	function applyText() {
		if (!text) return;
		const {index,mark} = text;
		const original = marks[index];
		if (!mark.text?.trim()) {
			if (original) remove();
		} else if (!original) commit([...marks,mark],marks.length);
		else if (mark.text !== original.text || mark.size !== original.size ||
			mark.color !== original.color || mark.bold !== original.bold) replace(index,mark);
		setText(undefined);
	}
	// Flush the draft before toolbar clicks (including copy, pin and save).
	// Style controls edit the draft without breaking an in-progress text entry.
	useEffect(() => {
		if (!text) return;
		function outside(e:globalThis.PointerEvent) {
			const target = e.target as Element;
			if (target !== canvas.current && !target.closest(".shot-inline-text,.shot-options")) applyText();
		}
		window.addEventListener("pointerdown",outside,true);
		return () => window.removeEventListener("pointerdown",outside,true);
	});
	function cancelDrag() {
		setPan(undefined);
		setDrag(undefined);
		setDraft(undefined);
	}
	const sx = area.width/source.width, sy = area.height/source.height;
	const below = !long && area.y + area.height + 125 < innerHeight;
	const above = !long && !below && area.y > 125;
	const position = below ? {top:area.y+area.height+12} : above ? {bottom:innerHeight-area.y+12} : {bottom:16};
	const cursor = pan ? "grabbing" : longView && (space || tool === "move") ? "grab" :
		tool === "move" ? long || edited ? "default" : "move" : tool === "text" ? "text" : "crosshair";
	return <>
		<canvas ref={canvas} width={source.width} height={source.height} style={{cursor}}
			onPointerDown={start} onPointerMove={move} onPointerUp={end}
			onPointerCancel={cancelDrag}
			onDoubleClick={() => {
				if (space || busy || text) return;
				if (active?.kind === "text") editText(selected,active);
				else if (!pin && tool === "move" && !active) void finish("copy");
			}} />
		{text && <textarea className="shot-inline-text" ref={input} aria-label="文字标注"
			wrap="off" spellCheck={false} value={text.mark.text ?? ""}
			style={{
				left:text.rect.x*sx,top:text.rect.y*sy,
				width:Math.min(source.width-text.rect.x,Math.max(text.mark.size*2,text.rect.width+4))*sx,
				height:Math.min(source.height-text.rect.y,text.rect.height+2)*sy,
				font:textFont({...text.mark,size:text.mark.size*sy}),lineHeight:1.25,color:text.mark.color
			}}
			onPointerDown={e => e.stopPropagation()}
			onChange={e => editText(text.index,{...text.mark,text:e.target.value})}
			onKeyDown={e => {
				if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
					e.preventDefault();
					if (!e.repeat) applyText();
				}
			}} />}
		{outline && <div className="shot-outline" style={{
			left:outline.x*sx,top:outline.y*sy,width:outline.width*sx,height:outline.height*sy
		}}>
			{active?.kind === "text" && corners.map(corner => <i key={corner} className="shot-text-handle"
				data-corner={corner} style={{
					left:corner.endsWith("w") ? 0 : "100%",top:corner.startsWith("n") ? 0 : "100%",cursor:corner+"-resize",
					// Keep the center of a small glyph reachable even at long-image fit zoom.
					marginLeft:outline.width*sx < 18 ? (corner.endsWith("w") ? -6 : 6) : 0,
					marginTop:outline.height*sy < 18 ? (corner.startsWith("n") ? -6 : 6) : 0
				}}
				onPointerDown={e => {
					e.stopPropagation();
					if (e.button !== 0 || drag || busy) return;
					e.currentTarget.setPointerCapture(e.pointerId);
					setDrag({index:selected,initial:active,start:point(e),corner});
				}} onPointerMove={move} onPointerUp={end} onPointerCancel={cancelDrag}/>)}
		</div>}
		{!drag && !moving && <div className="shot-controls" style={{...position,
			left:longView ? "50%" : clamp(area.x+area.width/2,Math.min(350,innerWidth/2),Math.max(innerWidth-350,innerWidth/2)),
			flexDirection:below ? "column" : "column-reverse"}} onPointerDown={e => {
				e.stopPropagation();
				if (text && (e.target as Element).closest(".shot-options button")) e.preventDefault();
			}} onPointerUp={e => {
				if (text && (e.target as Element).closest(".shot-options")) input.current?.focus({preventScroll:true});
			}}>
			<CaptureTools tool={tool} choose={t => { choose(t); select(-1); }} options={style} update={update}
				setting={setting} remove={active ? remove : undefined} undo={undoStack.current.length ? () => history(false) : undefined}
				redo={redoStack.current.length ? () => history(true) : undefined} watermark={() => show(true)}
				ocr={() => { if (!pan && !text) { report(""); setOcr(true); } }}
				ai={recipient ? () => void finish("ai") : undefined}
				active={watermark.mode !== "off"} finish={finish} cancel={() => void finish("cancel")} busy={busy} editingPin={!!pin} fit={longView?.fit} />
		</div>}
		{ocr && <CaptureOcr canvas={canvas} cache={ocrCache} close={closeOcr} discard={discardCapture}/>}
		{showWatermark && <div className="shot-modal" onPointerDown={e => e.stopPropagation()}>
			<section>
				<ConfigProvider theme={{algorithm:theme.defaultAlgorithm}}><WatermarkSettings value={watermark} onChange={value => {
					setWatermark(value);
					savedWatermark.current = value;
					if (!pin) api.persist(prefs.remember ? styles : prefs.tools,value);
				}} /></ConfigProvider>
				<div className="shot-bar"><button className="shot-primary" onClick={() => show(false)}>完成</button></div>
			</section>
		</div>}
	</>;
}
