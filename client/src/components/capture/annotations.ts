import { canvasOf } from "./stitch.ts";
import { drawWatermark, type WatermarkOptions } from "../watermark/watermark.ts";
import type { OcrCache } from "./ocr";

export type Point = {x: number; y: number};
export type Rect = Point & {width: number; height: number};
export type Tool = "move" | "box" | "ellipse" | "arrow" | "pen" | "text" | "mosaic" | "mask";
export type Style = {bold: boolean; color: string; stroke: number; size: number; block: number; strength: number};
export type Mark = Style & {kind: Exclude<Tool, "move">; points: Point[]; text?: string};
export type CaptureDocument = {source: HTMLCanvasElement; marks: Mark[]; watermark: WatermarkOptions; ocrCache?: OcrCache};

// Keep the original pixels separate so reopening a pin can edit existing marks
// and redraw its watermark exactly once.
export function drawCapture(ctx: CanvasRenderingContext2D, {source,marks,watermark}: CaptureDocument) {
	ctx.clearRect(0,0,source.width,source.height);
	ctx.drawImage(source,0,0);
	for (const mark of marks) drawMark(ctx,mark);
	drawWatermark(ctx,watermark);
}

export function initialStyle(raw: Record<string, unknown>): Style {
	const number = (key: string, min: number, max: number, fallback: number) => {
		const value = raw[key];
		return typeof value === "number" && Number.isFinite(value) ? clamp(value, min, max) : fallback;
	};
	return {
		bold: raw.bold === true,
		color: typeof raw.color === "string" && /^#[0-9a-f]{6}$/i.test(raw.color) ? raw.color : "#ff4438",
		stroke: number("stroke", 1, 32, 4), size: number("size", 10, 128, 24),
		block: number("block", 3, 64, 14), strength: number("strength", 10, 100, 100)
	};
}

export function clamp(n: number, min: number, max: number) {
	return Math.max(min, Math.min(n, max));
}

export function box(a: Point, b: Point): Rect {
	return {x: Math.min(a.x,b.x), y: Math.min(a.y,b.y), width: Math.abs(a.x-b.x), height: Math.abs(a.y-b.y)};
}

export function contains(r: Rect, p: Point) {
	return r.x <= p.x && p.x < r.x+r.width && r.y <= p.y && p.y < r.y+r.height;
}

export function moveCrop(r: Rect, dx: number, dy: number, area: Pick<Rect, "width" | "height">) {
	return {...r, x: clamp(r.x + dx, 0, area.width-r.width), y: clamp(r.y + dy, 0, area.height-r.height)};
}

export function resizeCrop(r: Rect, p: Point, handle: string) {
	const x = handle.includes("w") ? Math.min(p.x, r.x+r.width-1) : r.x;
	const y = handle.includes("n") ? Math.min(p.y, r.y+r.height-1) : r.y;
	return {x,y,
		width: handle.includes("e") ? Math.max(1,p.x-x) : r.x+r.width-x,
		height: handle.includes("s") ? Math.max(1,p.y-y) : r.y+r.height-y
	};
}

export function translate(mark: Mark, dx: number, dy: number) {
	return {...mark, points: mark.points.map(p => ({x:p.x+dx, y:p.y+dy}))};
}

export type TextCorner = "nw" | "ne" | "sw" | "se";

export function textFont(m: Mark) {
	return `${m.bold ? "bold " : ""}${m.size}px sans-serif`;
}

// Text is positioned in source pixels, independently of the preview zoom.
export function fitText(m: Mark, ctx: CanvasRenderingContext2D) {
	const r = bounds(m,ctx);
	const {x,y} = moveCrop(r,0,0,ctx.canvas);
	return x === r.x && y === r.y ? m : {...m,points:[{x,y}]};
}

export function resizeText(m: Mark, corner: TextCorner, dx:number, dy:number, ctx:CanvasRenderingContext2D) {
	const r = bounds(m,ctx);
	const west = corner.endsWith("w"), north = corner.startsWith("n");
	const x = west ? r.x+r.width : r.x, y = north ? r.y+r.height : r.y;
	// Project onto the diagonal to preserve proportions and fix the opposite corner.
	const w = west ? -r.width : r.width, h = north ? -r.height : r.height;
	const ratio = 1 + (dx*w+dy*h)/(w*w+h*h);
	const limit = Math.min((west ? x : ctx.canvas.width-x)/Math.max(1,r.width),
		(north ? y : ctx.canvas.height-y)/r.height);
	const size = clamp(Math.round(m.size*ratio),10,Math.min(128,Math.floor(m.size*limit+1e-6)));
	if (size === m.size) return m;
	const next = bounds({...m,size},ctx);
	return fitText({...m,size,points:[{x:west ? x-next.width : x,y:north ? y-next.height : y}]},ctx);
}

export function bounds(m: Mark, ctx: CanvasRenderingContext2D): Rect {
	let {x,y} = m.points[0];
	if (m.kind === "text") {
		ctx.font = textFont(m);
		const lines = (m.text ?? "").split("\n");
		const width = lines.reduce((n, line) => Math.max(n, ctx.measureText(line).width),0);
		return {x,y,width,height: lines.length * m.size * 1.25};
	}
	let right = x, bottom = y;
	for (const p of m.points) {
		x = Math.min(x,p.x);
		y = Math.min(y,p.y);
		right = Math.max(right,p.x);
		bottom = Math.max(bottom,p.y);
	}
	const pad = m.kind === "mosaic" ? m.stroke * 3 : m.stroke / 2;
	return {x:x-pad,y:y-pad,width:right-x+pad*2,height:bottom-y+pad*2};
}

export function hitTest(m: Mark, p: Point, ctx: CanvasRenderingContext2D) {
	const r = bounds(m, ctx);
	if (!contains({x:r.x-4,y:r.y-4,width:r.width+8,height:r.height+8},p)) return false;
	if (m.kind !== "pen" && m.kind !== "arrow" && m.kind !== "mosaic") return true;
	const tolerance = 5 + (m.kind === "mosaic" ? m.stroke*3 : m.stroke/2);
	return m.points.some((b,i) => {
		const a = m.points[i-1] ?? b;
		const dx = b.x-a.x, dy = b.y-a.y;
		const t = clamp(((p.x-a.x)*dx + (p.y-a.y)*dy)/(dx*dx+dy*dy || 1),0,1);
		return Math.hypot(p.x-a.x-t*dx, p.y-a.y-t*dy) <= tolerance;
	});
}

function trace(ctx: CanvasRenderingContext2D, points: Point[]) {
	const a = points[0];
	ctx.beginPath();
	ctx.moveTo(a.x,a.y);
	for (const p of points) ctx.lineTo(p.x,p.y);
	if (points.length === 1) ctx.lineTo(a.x+0.01,a.y);
}

export function hasEdits(marks: Mark[], undo: Mark[][], redo: Mark[][]) {
	return marks.length > 0 || undo.length > 0 || redo.length > 0;
}

export function mosaicRegion(r: Rect, source: Pick<Rect, "width" | "height">): Rect | undefined {
	const x = Math.max(0, Math.floor(r.x)), y = Math.max(0, Math.floor(r.y));
	const width = Math.min(source.width, Math.ceil(r.x + r.width)) - x;
	const height = Math.min(source.height, Math.ceil(r.y + r.height)) - y;
	if (width > 0 && height > 0) return {x, y, width, height};
}

function mosaic(ctx: CanvasRenderingContext2D, m: Mark) {
	const region = mosaicRegion(bounds(m,ctx),ctx.canvas);
	if (!region) return;
	const {x,y,width,height} = region;
	const small = canvasOf(Math.ceil(width/m.block), Math.ceil(height/m.block));
	small.getContext("2d")!.drawImage(ctx.canvas,x,y,width,height,0,0,small.width,small.height);
	const layer = canvasOf(width,height);
	const brush = layer.getContext("2d")!;
	brush.imageSmoothingEnabled = false;
	brush.drawImage(small,0,0,width,height);
	brush.globalCompositeOperation = "destination-in";
	brush.translate(-x,-y);
	if (m.kind === "mask") {
		const area = box(m.points[0],m.points.at(-1)!);
		brush.fillRect(area.x,area.y,area.width,area.height);
	} else {
		trace(brush,m.points);
		brush.lineWidth = m.stroke*6;
		brush.lineCap = brush.lineJoin = "round";
		brush.stroke();
	}
	ctx.globalAlpha = m.strength / 100;
	ctx.drawImage(layer,x,y);
}

export function drawMark(ctx: CanvasRenderingContext2D, m: Mark) {
	const a = m.points[0], b = m.points.at(-1)!;
	const {x,y,width,height} = box(a,b);
	ctx.save();
	ctx.lineWidth = m.stroke;
	ctx.strokeStyle = ctx.fillStyle = m.color;
	ctx.lineCap = ctx.lineJoin = "round";
	switch (m.kind) {
		case "box":
			ctx.strokeRect(x,y,width,height);
			break;
		case "ellipse":
			ctx.beginPath();
			ctx.ellipse(x+width/2,y+height/2,width/2,height/2,0,0,Math.PI*2);
			ctx.stroke();
			break;
		case "arrow": {
			const len = Math.min(Math.max(12,m.stroke*4),Math.hypot(width,height));
			ctx.translate(b.x,b.y);
			ctx.rotate(Math.atan2(b.y-a.y,b.x-a.x));
			ctx.beginPath();
			ctx.moveTo(-Math.hypot(width,height),0);
			ctx.lineTo(-len*0.6,0);
			ctx.stroke();
			ctx.beginPath();
			ctx.moveTo(0,0);
			ctx.lineTo(-len,len*0.48);
			ctx.lineTo(-len*0.7,0);
			ctx.lineTo(-len,-len*0.48);
			ctx.fill();
			break;
		}
		case "pen":
			trace(ctx,m.points);
			ctx.stroke();
			break;
		case "text":
			ctx.font = textFont(m);
			ctx.textBaseline = "top";
			m.text?.split("\n").forEach((line,i) => ctx.fillText(line,a.x,a.y+i*m.size*1.25));
			break;
		case "mosaic":
		case "mask":
			mosaic(ctx,m);
	}
	ctx.restore();
}
