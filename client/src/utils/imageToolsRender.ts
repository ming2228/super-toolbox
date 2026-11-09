import type {ImageDocument, ImageLayer, LayerFrame} from "./imageToolsDocument.ts";
import type {ImageOps} from "./imageToolsTypes.ts";

/** The same composition is used for preview and full-resolution export. */
export function drawImageComposition(
	ctx: CanvasRenderingContext2D, doc: ImageDocument,
	imageForLayer: (layer: ImageLayer) => CanvasImageSource | undefined,
	options: {jpegBackground?: boolean; transparentFill?: CanvasPattern} = {}
): void {
	const {width, height, background} = doc.canvas;
	ctx.save();
	ctx.beginPath();
	ctx.rect(0, 0, width, height);
	ctx.clip();
	ctx.clearRect(0, 0, width, height);
	if (options.jpegBackground || options.transparentFill) {
		ctx.fillStyle = options.jpegBackground ? "#ffffff" : options.transparentFill!;
		ctx.fillRect(0, 0, width, height);
	}
	if (background) {
		ctx.fillStyle = background;
		ctx.fillRect(0, 0, width, height);
	}
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = "high";
	for (const layer of doc.layers) {
		if (!layer.visible) continue;
		const image = imageForLayer(layer);
		if (!image) continue;
		const {x, y, width: w, height: h} = layer.frame;
		ctx.drawImage(image, x, y, w, h);
	}
	ctx.restore();
}

export function cropLayerOps(ops: ImageOps): ImageOps {
	return {...ops, crop: null, rotateQuarterTurns: 0, flipH: false, flipV: false, resize: {mode: "none"}};
}

/** Keep the layer's current pixel scale when its content is cropped. */
export function croppedLayerFrame(frame: LayerFrame, previous: {width: number; height: number}, next: {width: number; height: number}): LayerFrame {
	return {...frame, width: Math.max(1, Math.round(frame.width * next.width / Math.max(1, previous.width))),
		height: Math.max(1, Math.round(frame.height * next.height / Math.max(1, previous.height)))};
}
