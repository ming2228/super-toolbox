import type {ExportFormat, PixelBuffer} from "./imageToolsTypes.ts";

export type ImageExportOptions = {
	format: ExportFormat;
	jpegMatte: string;
	trimTransparent: boolean;
};

export function transparentContentBounds(source: PixelBuffer): {x: number; y: number; width: number; height: number} | null {
	const {data, width, height} = source;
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
	return right < 0 ? null : {x: left, y: top, width: right - left + 1, height: bottom - top + 1};
}

export function prepareImageExportCanvas(
	source: HTMLCanvasElement,
	options: ImageExportOptions,
	createCanvas: () => HTMLCanvasElement = () => document.createElement("canvas")
): HTMLCanvasElement {
	if (!options.trimTransparent && options.format !== "jpeg") return source;
	let bounds = {x: 0, y: 0, width: source.width, height: source.height};
	// Find visible content before the JPEG matte makes every output pixel opaque.
	if (options.trimTransparent) {
		const context = source.getContext("2d");
		if (!context) throw new Error("无法读取画布内容");
		const contentBounds = transparentContentBounds(context.getImageData(0, 0, source.width, source.height));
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
