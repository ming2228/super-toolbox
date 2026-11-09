import {useEffect, useRef, useState} from "react";
import {Button, Space, Tooltip} from "antd";
import {ExpandOutlined, ZoomInOutlined, ZoomOutOutlined} from "@ant-design/icons";
import {hitTestLayer, resizeLayerFrame, type ImageDocument, type ImageLayer, type LayerFrame, type ResizeCorner} from "../../utils/imageToolsDocument.ts";
import {drawImageComposition} from "../../utils/imageToolsRender.ts";
import {snapLayerFrame,type SnapGuides} from "../../utils/imageToolsSnap.ts";

type View = {zoom: number; x: number; y: number};
type Drag = {type: "move" | "resize" | "pan"; id: string; pointer: number; corner?: ResizeCorner;
	startX: number; startY: number; frame: LayerFrame; view: View};
type Props = {
	doc: ImageDocument; imageForLayer: (layer: ImageLayer) => CanvasImageSource | undefined;
	previewVersion: number; lockAspect: boolean;
	onSelect: (id: string | null) => void;
	onFrameChange: (id: string, frame: LayerFrame, group: string) => void;
	onGestureEnd: () => void; onFiles: (files: File[]) => void;
};

export default function ImageCanvasEditor(props: Props) {
	const {doc, imageForLayer, previewVersion, lockAspect, onSelect, onFrameChange, onGestureEnd, onFiles} = props;
	const hostRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const [view, setView] = useState<View>({zoom: 1, x: 0, y: 0});
	const viewRef = useRef(view); viewRef.current = view;
	const dragRef = useRef<Drag | null>(null);
	const [dragOver, setDragOver] = useState(false);
	const [surface, setSurface] = useState({width: 1, height: 1});
	const [cursor, setCursor] = useState("grab");
	const [snapGuides,setSnapGuides]=useState<SnapGuides>({});
	const selected = doc.layers.find(layer => layer.id === doc.selectedId && layer.visible);

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const observer = new ResizeObserver(() => {
			const rect = host.getBoundingClientRect();
			const dpr = window.devicePixelRatio || 1;
			setSurface({width: Math.max(1, Math.round(rect.width * dpr)), height: Math.max(1, Math.round(rect.height * dpr))});
		});
		observer.observe(host);
		return () => observer.disconnect();
	}, []);

	const fit = () => {
		const zoom = Math.max(0.01, Math.min((surface.width - 64) / doc.canvas.width, (surface.height - 64) / doc.canvas.height));
		setView({zoom, x: (surface.width - doc.canvas.width * zoom) / 2, y: (surface.height - doc.canvas.height * zoom) / 2});
	};
	useEffect(fit, [doc.canvas.width, doc.canvas.height, surface.width, surface.height]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		canvas.width = surface.width; canvas.height = surface.height;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;
		ctx.fillStyle = "#111318"; ctx.fillRect(0, 0, canvas.width, canvas.height);
		ctx.save();
		ctx.translate(view.x, view.y); ctx.scale(view.zoom, view.zoom);
		const tile = document.createElement("canvas"); tile.width = 20; tile.height = 20;
		const tileCtx = tile.getContext("2d")!;
		tileCtx.fillStyle = "#292d35"; tileCtx.fillRect(0, 0, 20, 20);
		tileCtx.fillStyle = "#363b45"; tileCtx.fillRect(0, 0, 10, 10); tileCtx.fillRect(10, 10, 10, 10);
		const pattern = ctx.createPattern(tile, "repeat")!;
		pattern.setTransform(new DOMMatrix().scale(1 / view.zoom));
		drawImageComposition(ctx, doc, imageForLayer, {transparentFill: pattern});
		ctx.strokeStyle = "#5d6470"; ctx.lineWidth = 1 / view.zoom;
		ctx.strokeRect(0, 0, doc.canvas.width, doc.canvas.height);
		if (selected) {
			const {x, y, width, height} = selected.frame;
			ctx.strokeStyle = "#4096ff"; ctx.lineWidth = 1.5 / view.zoom;
			ctx.strokeRect(x, y, width, height);
			const size = 8 * (window.devicePixelRatio || 1) / view.zoom;
			for (const [cx, cy] of [[x,y],[x+width,y],[x,y+height],[x+width,y+height]]) {
				ctx.fillStyle = "#ffffff"; ctx.fillRect(cx-size/2,cy-size/2,size,size);
				ctx.strokeRect(cx-size/2,cy-size/2,size,size);
			}
		}
		ctx.strokeStyle="#f759ab";ctx.lineWidth=1/view.zoom;ctx.setLineDash([5/view.zoom,4/view.zoom]);
		if(snapGuides.x!==undefined) {ctx.beginPath();ctx.moveTo(snapGuides.x,0);ctx.lineTo(snapGuides.x,doc.canvas.height);ctx.stroke();}
		if(snapGuides.y!==undefined) {ctx.beginPath();ctx.moveTo(0,snapGuides.y);ctx.lineTo(doc.canvas.width,snapGuides.y);ctx.stroke();}
		ctx.restore();
	}, [doc, view, surface, selected, imageForLayer, previewVersion,snapGuides]);

	const point = (clientX: number, clientY: number) => {
		const canvas = canvasRef.current!;
		const rect = canvas.getBoundingClientRect();
		return {x: (clientX - rect.left) * canvas.width / Math.max(1, rect.width), y: (clientY - rect.top) * canvas.height / Math.max(1, rect.height)};
	};
	const zoomAt = (factor: number, x: number, y: number) => setView(previous => {
		const zoom = Math.min(64, Math.max(0.01, previous.zoom * factor));
		return {zoom, x: x - (x - previous.x) * zoom / previous.zoom, y: y - (y - previous.y) * zoom / previous.zoom};
	});
	useEffect(() => {
		const canvas = canvasRef.current!;
		const wheel = (event: WheelEvent) => {
			event.preventDefault();
			const p = point(event.clientX, event.clientY);
			zoomAt(event.deltaY < 0 ? 1.1 : 1 / 1.1, p.x, p.y);
		};
		canvas.addEventListener("wheel", wheel, {passive: false});
		return () => canvas.removeEventListener("wheel", wheel);
	}, []);

	const cornerAt = (px: number, py: number): ResizeCorner | undefined => {
		if (!selected) return;
		const f = selected.frame;
		const tolerance = 10 * (window.devicePixelRatio || 1) / view.zoom;
		return ([ ["nw",f.x,f.y], ["ne",f.x+f.width,f.y], ["sw",f.x,f.y+f.height], ["se",f.x+f.width,f.y+f.height] ] as const)
			.find(([,x,y]) => Math.abs(px-x) <= tolerance && Math.abs(py-y) <= tolerance)?.[0];
	};
	const endDrag = (event: React.PointerEvent<HTMLCanvasElement>) => {
		if (!dragRef.current || dragRef.current.pointer !== event.pointerId) return;
		dragRef.current = null;
		setSnapGuides({});
		if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
		onGestureEnd();
	};
	return <div ref={hostRef} className={`image-tools-editor image-layer-editor${dragOver ? " drag-over" : ""}`}
		onDragOver={event => {event.preventDefault(); setDragOver(true);}}
		onDragLeave={() => setDragOver(false)} onDrop={event => {event.preventDefault(); setDragOver(false); onFiles(Array.from(event.dataTransfer.files));}}>
		<canvas ref={canvasRef} className="image-tools-canvas" aria-label="图片画布" style={{cursor}}
			onContextMenu={event => event.preventDefault()}
			onPointerDown={event => {
				if (event.button !== 0 && event.button !== 1) return;
				const p = point(event.clientX,event.clientY), v = viewRef.current;
				const x = (p.x-v.x)/v.zoom, y = (p.y-v.y)/v.zoom;
				const pan = event.button === 1 || event.altKey;
				const corner = pan ? undefined : cornerAt(x,y);
				const hit = pan ? undefined : hitTestLayer(doc.layers,x,y);
				const target = corner ? selected : hit;
				if (!pan) onSelect(target?.id ?? null);
				dragRef.current = {type: pan || !target ? "pan" : corner ? "resize" : "move", id: target?.id ?? "", corner,
					pointer: event.pointerId, startX:p.x,startY:p.y,frame:target?.frame ?? {x:0,y:0,width:1,height:1},view:v};
				event.currentTarget.setPointerCapture(event.pointerId);
			}}
			onPointerMove={event => {
				const p = point(event.clientX,event.clientY), drag = dragRef.current;
				if (!drag) {
					const x=(p.x-view.x)/view.zoom, y=(p.y-view.y)/view.zoom;
					const corner=cornerAt(x,y);
					setCursor(corner ? (corner === "nw" || corner === "se" ? "nwse-resize" : "nesw-resize") : hitTestLayer(doc.layers,x,y) ? "move" : "grab");
					return;
				}
				if (drag.pointer !== event.pointerId) return;
				const dx=(p.x-drag.startX)/drag.view.zoom,dy=(p.y-drag.startY)/drag.view.zoom;
				if (drag.type === "pan") setView({...drag.view,x:drag.view.x+p.x-drag.startX,y:drag.view.y+p.y-drag.startY});
				else {
					let frame = drag.type === "resize" ? resizeLayerFrame(drag.frame,drag.corner!,dx,dy,lockAspect) :
						{...drag.frame,x:Math.round(drag.frame.x+dx),y:Math.round(drag.frame.y+dy)};
					if(drag.type==="move") {
						const snapped=event.shiftKey ? {frame,guides:{}} : snapLayerFrame(frame,doc.canvas,6*(window.devicePixelRatio || 1)/drag.view.zoom);
						frame=snapped.frame;
						setSnapGuides(previous=>previous.x===snapped.guides.x && previous.y===snapped.guides.y ? previous : snapped.guides);
					}
					onFrameChange(drag.id,frame,`pointer:${drag.id}:${drag.pointer}`);
				}
			}}
			onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={event => {if (dragRef.current?.pointer === event.pointerId) {dragRef.current=null;setSnapGuides({}); onGestureEnd();}}}
		/>
		<div className="image-tools-canvas-info">{doc.canvas.width} × {doc.canvas.height} px · {doc.layers.length} 个图层</div>
		<Space className="image-tools-zoom">
			<Tooltip title="缩小视图"><Button aria-label="缩小视图" size="small" icon={<ZoomOutOutlined/>} onClick={()=>zoomAt(1/1.1,surface.width/2,surface.height/2)}/></Tooltip>
			<span>{Math.round(view.zoom/(window.devicePixelRatio || 1)*100)}%</span>
			<Tooltip title="放大视图"><Button aria-label="放大视图" size="small" icon={<ZoomInOutlined/>} onClick={()=>zoomAt(1.1,surface.width/2,surface.height/2)}/></Tooltip>
			<Tooltip title="适应窗口"><Button aria-label="适应窗口" size="small" icon={<ExpandOutlined/>} onClick={fit}/></Tooltip>
		</Space>
		{!doc.layers.length && <div className="image-layer-empty">拖入图片创建图层，或点击“导入图片”</div>}
	</div>;
}
