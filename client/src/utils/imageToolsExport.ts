import type {ExportFormat, PixelBuffer, TrimSides} from "./imageToolsTypes.ts";

export const DEFAULT_EXPORT_TRIM_SIDES:Readonly<TrimSides>=Object.freeze({top:true,bottom:true,left:true,right:true});

export type ImageExportOptions = {
	format: ExportFormat;
	jpegMatte: string;
	trimTransparent: boolean;
	trimTransparentSides?: TrimSides;
};

export function transparentContentBounds(source: PixelBuffer,sides:TrimSides=DEFAULT_EXPORT_TRIM_SIDES): {x: number; y: number; width: number; height: number} | null {
	const {data, width, height} = source;
	if(!Object.values(sides).some(Boolean)) return {x:0,y:0,width,height};
	let left = width, top = height, right = -1, bottom = -1;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (!(data[(y * width + x) * 4 + 3] > 0)) continue;
			left = Math.min(left, x);
			top = Math.min(top, y);
			right = Math.max(right, x);
			bottom = Math.max(bottom, y);
		}
	}
	if(right<0) return null;
	const x=sides.left?left:0,y=sides.top?top:0;
	return {x,y,width:(sides.right?right+1:width)-x,height:(sides.bottom?bottom+1:height)-y};
}

export function prepareImageExportCanvas(
	source: HTMLCanvasElement,
	options: ImageExportOptions,
	createCanvas: () => HTMLCanvasElement = () => document.createElement("canvas")
): HTMLCanvasElement {
	const sides=options.trimTransparentSides ?? DEFAULT_EXPORT_TRIM_SIDES;
	const shouldTrim=options.trimTransparent && Object.values(sides).some(Boolean);
	if (!shouldTrim && options.format !== "jpeg") return source;
	let bounds = {x: 0, y: 0, width: source.width, height: source.height};
	// Find visible content before the JPEG matte makes every output pixel opaque.
	if (shouldTrim) {
		const context = source.getContext("2d");
		if (!context) throw new Error("无法读取画布内容");
		const contentBounds = transparentContentBounds(context.getImageData(0, 0, source.width, source.height),sides);
		if (!contentBounds) throw new Error("画布内容完全透明，无法裁切，请关闭裁切透明区域或添加可见图层");
		bounds = contentBounds;
	}

	const output = createCanvas();
	output.width = bounds.width;
	output.height = bounds.height;
	const context = output.getContext("2d");
	if (!context) throw new Error("无法创建导出画布");
	if (options.format === "jpeg") {
		context.fillStyle = options.jpegMatte;
		context.fillRect(0, 0, bounds.width, bounds.height);
	}
	context.drawImage(source, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0, bounds.width, bounds.height);
	return output;
}
