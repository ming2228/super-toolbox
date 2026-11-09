import {createDefaultImageOps, type ImageOps, type PixelBuffer, type SourceKind} from "./imageToolsTypes.ts";

export type LayerFrame = {x: number; y: number; width: number; height: number};
export type ResizeCorner = "nw" | "ne" | "sw" | "se";
export type ImageLayer = {
	id: string; name: string; kind: SourceKind; source: PixelBuffer;
	ops: ImageOps; frame: LayerFrame; visible: boolean;
};
export type CanvasSettings = {width: number; height: number; background: string | null; initialized: boolean};
export type ImageDocument = {canvas: CanvasSettings; layers: ImageLayer[]; selectedId: string | null};
export type DocumentHistory = {past: ImageDocument[]; present: ImageDocument; future: ImageDocument[]; group: string | null};
export const MAX_IMAGE_EDGE = 16384;
export const MAX_CANVAS_PIXELS = 32_000_000;

export function validCanvasSize(width: number, height: number): boolean {
	return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
		width <= MAX_IMAGE_EDGE && height <= MAX_IMAGE_EDGE && width * height <= MAX_CANVAS_PIXELS;
}

export function createImageDocument(): ImageDocument {
	return {canvas: {width: 800, height: 600, background: null, initialized: false}, layers: [], selectedId: null};
}

export function createImageLayer(id: string, name: string, kind: SourceKind, source: PixelBuffer): ImageLayer {
	return {id, name, kind, source, ops: createDefaultImageOps(kind), visible: true,
		frame: {x: 0, y: 0, width: source.width, height: source.height}};
}

export function addImageLayers(doc: ImageDocument, layers: ImageLayer[]): ImageDocument {
	if (!layers.length) return doc;
	const first = layers[0];
	const canvas = !doc.canvas.initialized && validCanvasSize(first.source.width, first.source.height)
		? {...doc.canvas, width: first.source.width, height: first.source.height, initialized: true}
		: {...doc.canvas, initialized: true};
	const added = layers.map(layer => ({...layer, frame: {...layer.frame,
		x: Math.round((canvas.width - layer.frame.width) / 2), y: Math.round((canvas.height - layer.frame.height) / 2)}}));
	return {...doc, canvas, layers: [...doc.layers, ...added], selectedId: added.at(-1)!.id};
}

export function updateCanvas(doc: ImageDocument, patch: Partial<CanvasSettings>): ImageDocument {
	const canvas = {...doc.canvas, ...patch, initialized: true};
	if (!validCanvasSize(canvas.width, canvas.height)) return doc;
	if (Object.keys(canvas).every(key => canvas[key as keyof CanvasSettings] === doc.canvas[key as keyof CanvasSettings])) return doc;
	return {...doc, canvas};
}

export function patchLayer(doc: ImageDocument, id: string, patch: Partial<Pick<ImageLayer, "name" | "ops" | "frame" | "visible">>): ImageDocument {
	let changed = false;
	const layers = doc.layers.map(layer => {
		if (layer.id !== id || Object.entries(patch).every(([key, value]) => layer[key as keyof ImageLayer] === value)) return layer;
		changed = true;
		return {...layer, ...patch};
	});
	return changed ? {...doc, layers} : doc;
}

export function selectLayer(doc: ImageDocument, id: string | null): ImageDocument {
	const selectedId = doc.layers.some(layer => layer.id === id) ? id : null;
	return selectedId === doc.selectedId ? doc : {...doc, selectedId};
}

export function removeLayer(doc: ImageDocument, id: string): ImageDocument {
	const index = doc.layers.findIndex(layer => layer.id === id);
	if (index < 0) return doc;
	const layers = doc.layers.filter(layer => layer.id !== id);
	const selectedId = doc.selectedId === id ? (layers[Math.min(index, layers.length - 1)]?.id ?? null) : doc.selectedId;
	return {...doc, layers, selectedId};
}

/** Layers are stored back to front, so +1 brings a layer forward. */
export function moveLayer(doc: ImageDocument, id: string, direction: -1 | 1): ImageDocument {
	const index = doc.layers.findIndex(layer => layer.id === id);
	const target = index + direction;
	if (index < 0 || target < 0 || target >= doc.layers.length) return doc;
	const layers = [...doc.layers];
	[layers[index], layers[target]] = [layers[target], layers[index]];
	return {...doc, layers};
}

export function hitTestLayer(layers: ImageLayer[], x: number, y: number): ImageLayer | undefined {
	return layers.findLast(layer => layer.visible && x >= layer.frame.x && y >= layer.frame.y &&
		x <= layer.frame.x + layer.frame.width && y <= layer.frame.y + layer.frame.height);
}

export function resizeLayerFrame(frame: LayerFrame, corner: ResizeCorner, dx: number, dy: number, lockAspect: boolean): LayerFrame {
	const west = corner.includes("w"), north = corner.includes("n");
	let width = Math.min(MAX_IMAGE_EDGE, Math.max(1, frame.width + (west ? -dx : dx)));
	let height = Math.min(MAX_IMAGE_EDGE, Math.max(1, frame.height + (north ? -dy : dy)));
	if (lockAspect) {
		const factorX = width / frame.width, factorY = height / frame.height;
		let scale = Math.abs(factorX - 1) >= Math.abs(factorY - 1) ? factorX : factorY;
		scale = Math.max(1 / Math.min(frame.width, frame.height), Math.min(scale, MAX_IMAGE_EDGE / Math.max(frame.width, frame.height)));
		width = Math.max(1, Math.round(frame.width * scale));
		height = Math.max(1, Math.round(frame.height * scale));
	}
	return {x: west ? frame.x + frame.width - width : frame.x,
		y: north ? frame.y + frame.height - height : frame.y, width: Math.round(width), height: Math.round(height)};
}

export function createDocumentHistory(present: ImageDocument): DocumentHistory {
	return {past: [], present, future: [], group: null};
}

export function commitDocument(history: DocumentHistory, next: ImageDocument, group: string | null = null): DocumentHistory {
	if (next === history.present) return history;
	const continuing = group !== null && history.group === group;
	return {past: continuing ? history.past : [...history.past, history.present].slice(-100),
		present: next, future: [], group};
}

export function endHistoryGroup(history: DocumentHistory): DocumentHistory {
	return history.group === null ? history : {...history, group: null};
}

export function undoDocument(history: DocumentHistory): DocumentHistory {
	const previous = history.past.at(-1);
	return previous ? {past: history.past.slice(0, -1), present: previous, future: [history.present, ...history.future], group: null} : endHistoryGroup(history);
}

export function redoDocument(history: DocumentHistory): DocumentHistory {
	const next = history.future[0];
	return next ? {past: [...history.past, history.present].slice(-100), present: next, future: history.future.slice(1), group: null} : endHistoryGroup(history);
}
