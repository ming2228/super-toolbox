import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { CameraOutlined, CloseOutlined, PauseOutlined, PlayCircleOutlined, VerticalAlignBottomOutlined } from "@ant-design/icons";
import type { CaptureApi } from "./api";
import { box, clamp, contains, moveCrop, resizeCrop, type Point, type Rect } from "./annotations";
import { CaptureEditor } from "./CaptureEditor";
import { crop, useScrollCapture, wheelPixels } from "./useScrollCapture";
import {useLongViewport} from "./useLongViewport";
import "./capture.css";

type Action = {start:Point; original?:Rect; handle:string; previous?:Rect};
const handles = ["nw","n","ne","e","se","s","sw","w"];
const viewport = () => ({width:innerWidth,height:innerHeight});

function Preview({source,prepended}: {source:HTMLCanvasElement;prepended:boolean}) {
	const canvas = useRef<HTMLCanvasElement>(null);
	useLayoutEffect(() => {
		const view = canvas.current!;
		view.width = Math.min(220,source.width);
		view.height = Math.round(source.height * view.width/source.width);
		view.getContext("2d")!.drawImage(source,0,0,view.width,view.height);
		view.parentElement!.scrollTop = prepended ? 0 : view.height;
	},[source,prepended]);
	return <canvas ref={canvas} />;
}

function Lens({source,p,scale}: {source:HTMLCanvasElement;p:Point;scale:Point}) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const [color,setColor] = useState("");
	const x = Math.min(p.x,source.width-1), y = Math.min(p.y,source.height-1);
	useLayoutEffect(() => {
		const ctx = canvas.current!.getContext("2d",{willReadFrequently:true})!;
		ctx.imageSmoothingEnabled = false;
		ctx.clearRect(0,0,126,90);
		ctx.drawImage(source,x-10,y-7,21,15,0,0,126,90);
		setColor("#"+Array.from(ctx.getImageData(63,45,1,1).data.slice(0,3),v => v.toString(16).padStart(2,"0")).join("").toUpperCase());
		ctx.strokeStyle = "#147aff";
		ctx.strokeRect(59.5,41.5,7,7);
	},[source,x,y]);
	const left = x/scale.x, top = y/scale.y;
	return <div className="shot-lens" style={{left:left + (left+154 < innerWidth ? 18 : -148), top:top+(top+166 < innerHeight ? 18 : -154)}}>
		<canvas ref={canvas} width={126} height={90} />
		<div>{x}, {y}</div><div>{color}</div>
	</div>;
}

export default function CaptureOverlay({api}: {api:CaptureApi}) {
	const {initial,preferences} = api;
	const [size,setSize] = useState(viewport);
	const [mode,setMode] = useState<"shot"|"scroll">("shot");
	const [pointer,setPointer] = useState<Point>();
	const [manual,setManual] = useState(false);
	const [elements,setElements] = useState<Rect[]>([]);
	const [level,setLevel] = useState(0);
	const [selection,select] = useState<Rect>();
	const [action,setAction] = useState<Action>();
	const [message,report] = useState("");
	const backdrop = useRef<HTMLCanvasElement>(null);
	const scroll = useScrollCapture(api,selection,report,backdrop);
	const scanning = mode === "scroll" && !scroll.done;
	const [edited,lockCrop] = useState(false);
	const locked = edited || scroll.live || scroll.busy || scroll.auto || !!scroll.image || scroll.done;
	const scale = {x:initial.width/size.width,y:initial.height/size.height};
	const smart = preferences.smart && !manual && !selection && !action;
	const hover = smart && pointer && elements[level] && contains(elements[level],pointer) ? elements[level] : undefined;

	useLayoutEffect(() => {
		backdrop.current!.getContext("2d")!.drawImage(initial,0,0);
		backdrop.current!.focus({preventScroll:true});
		const resize = () => setSize(viewport());
		window.addEventListener("resize",resize);
		return () => window.removeEventListener("resize",resize);
	},[initial]);

	useEffect(() => {
		if (!smart || !pointer) return;
		let stale = false;
		const timer = setTimeout(async () => {
			try {
				const matches = await api.elements(pointer.x,pointer.y);
				if (stale) return;
				const rects = matches.map(([x,y,width,height]) => ({
					x:Math.max(0,x), y:Math.max(0,y),
					width:Math.min(initial.width,x+width)-Math.max(0,x),
					height:Math.min(initial.height,y+height)-Math.max(0,y)
				})).filter(r => contains(r,pointer));
				rects.sort((a,b) => a.width*a.height-b.width*b.height);
				setElements(rects);
				setLevel(0);
			} catch {
				if (!stale) setElements([]);
			}
		},65);
		return () => { stale = true; clearTimeout(timer); };
	},[api,initial,pointer,smart]);

	function point(e:Pick<PointerEvent,"clientX"|"clientY">):Point {
		return {x:clamp(Math.round(e.clientX*scale.x),0,initial.width),y:clamp(Math.round(e.clientY*scale.y),0,initial.height)};
	}
	function start(e:PointerEvent) {
		if (locked || e.button !== 0 || action) return;
		const p = point(e);
		const target = e.target as HTMLElement;
		const handle = target.dataset.handle || (selection && contains(selection,p) ? "move" : "new");
		target.setPointerCapture(e.pointerId);
		setAction({start:p,original:handle === "new" ? hover : selection,handle,previous:selection});
		setPointer(p);
		report("");
	}
	function update(e:PointerEvent,finish = false) {
		if (locked) return;
		const p = point(e);
		if (!selection || action) setPointer(p);
		if (!action) return;
		const {start,original,handle} = action;
		const dx = p.x-start.x, dy = p.y-start.y;
		if (handle === "new") {
			if (Math.abs(dx)+Math.abs(dy) >= 3) {
				const r = box(start,p);
				select(r.width && r.height ? r : undefined);
			} else if (finish) select(original ?? action.previous);
		} else if (original) select(handle === "move" ? moveCrop(original,dx,dy,initial) : resizeCrop(original,p,handle));
		if (finish) setAction(undefined);
	}

	useEffect(() => {
		function key(e:KeyboardEvent) {
			if (e.defaultPrevented || (e.target as Element)?.closest?.(".shot-ocr")) return;
			setManual(e.ctrlKey || e.metaKey);
			if (e.type === "keyup") return;
			if (e.key==="Enter" && scanning && selection && !action && !e.isComposing &&
				!(e.target as HTMLElement)?.closest?.(".shot-modal,input,textarea,select,[contenteditable=true]")) {
				e.preventDefault();
				e.stopPropagation();
				if(!e.repeat) scroll.copy();
				return;
			}
			if (e.key === "Escape" && (!selection || scanning || action?.handle === "new" && action.previous !== selection)) {
				e.preventDefault();
				if (e.repeat) return;
				if (scroll.auto) scroll.toggle();
				else api.cancel();
				return;
			}
			if ((e.target as HTMLElement)?.closest?.(".shot-modal,input,textarea") || locked || action) return;
			if (!e.key.startsWith("Arrow")) return;
			e.preventDefault();
			const distance = e.shiftKey ? 10 : 1;
			const dx = e.key === "ArrowLeft" ? -distance : e.key === "ArrowRight" ? distance : 0;
			const dy = e.key === "ArrowUp" ? -distance : e.key === "ArrowDown" ? distance : 0;
			if (selection) select(moveCrop(selection,dx,dy,initial));
			else if (pointer) setPointer({x:clamp(pointer.x+dx,0,initial.width-1),y:clamp(pointer.y+dy,0,initial.height-1)});
		}
		window.addEventListener("keydown",key,true);
		window.addEventListener("keyup",key);
		return () => {
			window.removeEventListener("keydown",key,true);
			window.removeEventListener("keyup",key);
		};
	});

	const creating = action?.handle === "new" && action.previous !== selection;
	const source = useMemo(() => scroll.image ?? (!creating && !scanning && selection ? crop(initial,selection) : undefined),
		[initial,scroll.image,selection,creating,scanning]);

	useLayoutEffect(() => {
		if(!scanning || !scroll.legacy || !scroll.view)return;
		backdrop.current?.getContext("2d")?.drawImage(scroll.view,0,0);
	},[scanning,scroll.legacy,scroll.legacy && scroll.view]);
	const r = selection ?? hover;
	const longView = useLongViewport(scroll.done ? source : undefined, size);
	const area = longView?.area ?? (r && {x:r.x/scale.x,y:r.y/scale.y,width:r.width/scale.x,height:r.height/scale.y});
	function switchMode(value:typeof mode) {
		setMode(value);
		scroll.reset();
		report("");
	}
	return <div className="shot-root" onContextMenu={e => e.preventDefault()} onPointerDown={start}
		onPointerMove={e => update(e)} onPointerUp={e => update(e,true)} onPointerCancel={() => { if (action) select(action.previous); setAction(undefined); }}
		onWheel={e => {
			if (scanning && selection && !action && !scroll.auto && e.deltaY !== 0 && contains(selection,point(e))) {
				void scroll.step(point(e),wheelPixels(e.deltaY,e.deltaMode,selection.height));
			}
			else if (smart && elements.length) setLevel(i => clamp(i+Math.sign(e.deltaY),0,elements.length-1));
		}}>
		<canvas className="shot-backdrop" tabIndex={-1} ref={backdrop} width={initial.width} height={initial.height} />
		{!area && <div className="shot-dim" />}
		<div ref={longView?.ref} className={scroll.done ? "shot-viewport shot-long-viewport" : ""}>
			{area && r && <div className="shot-crop" style={{left:area.x,top:area.y,width:area.width,height:area.height,pointerEvents:selection ? "auto" : "none"}}>
				{selection && source && !scanning &&
					<CaptureEditor longView={longView} lockCrop={lockCrop} api={api} source={source} area={area} long={scroll.done} moving={!!action} report={report} />}
				{selection && !locked && handles.map(h => <i key={h} data-handle={h} style={{
					left:h.includes("w") ? "0%" : h.includes("e") ? "100%" : "50%",
					top:h.includes("n") ? "0%" : h.includes("s") ? "100%" : "50%",cursor:h+"-resize"
				}} />)}
				<span className="shot-dimensions" style={{top:area.y > 28 ? -26 : 4,left:Math.min(0,innerWidth-area.x-105)}}>
					{r.width} × {scroll.image?.height ?? scroll.height ?? r.height}
				</span>
			</div>}
		</div>
		{!action && !scroll.done && <div className="shot-top" onWheel={e=>e.stopPropagation()} onPointerDown={e => e.stopPropagation()}>
			<div className="shot-bar">
				<>
					<button aria-pressed={!scanning} disabled={locked} onClick={() => switchMode("shot")}><CameraOutlined />截图</button>
					<button aria-pressed={scanning} disabled={locked} onClick={() => switchMode("scroll")}><VerticalAlignBottomOutlined />滚动截图</button>
				</>
				{scanning && selection && <>
					<span className="shot-sep" />
					<button disabled={scroll.failed} onClick={scroll.toggle}>{scroll.auto ? <><PauseOutlined />暂停</> : <><PlayCircleOutlined />自动滚动</>}</button>
					<button className="shot-primary" disabled={scroll.busy} onClick={scroll.finish}>结束并编辑</button>
				</>}
				<button title="取消截图 (Esc)" onClick={api.cancel}><CloseOutlined /></button>
			</div>
			{edited && !scroll.done && <div className="shot-hint">已有标注或编辑记录，选区已锁定 · 按 Esc 退出后可重新截图</div>}
			{!selection && <div className="shot-hint">拖动框选{smart && " · 单击选中元素 · 滚轮切换层级 · 按住 Ctrl / ⌘ 关闭吸附"} · Esc 退出</div>}
			{scanning && selection && <div className="shot-hint">{scroll.busy ? "正在处理…" : scroll.failed ? "已暂停 · 可结束并编辑已拼接内容" : scroll.legacy ? "兼容模式 · 分段滚动" : scroll.auto ? "自动滚动中 · Esc 暂停 · Enter 复制" : "在选区内上下滚动 · Enter 复制"}</div>}
		</div>}
		{scanning && scroll.preview && <aside className="shot-preview" style={area && area.x+area.width>innerWidth-246 && area.x>246 ? {left:16,right:"auto"} : undefined} onWheel={e => e.stopPropagation()}>
			<Preview source={scroll.preview} prepended={scroll.prepended} />
		</aside>}
		{preferences.magnifier && pointer && (!selection || action && action.handle !== "move") &&
			<Lens source={initial} p={pointer} scale={scale} />}
		{message && <div role="alert" className="shot-error">{message}</div>}
	</div>;
}
