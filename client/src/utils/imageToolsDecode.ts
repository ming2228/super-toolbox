import {sourceKindFromFile, type PixelBuffer, type SourceKind} from "./imageToolsTypes.ts";

const DECODE_FAIL = "无法解码该图片";

export async function decodeImageFile(
	file: File
): Promise<{ok: true; buffer: PixelBuffer; kind: SourceKind} | {ok: false; message: string; kind: SourceKind}> {
	const kind = sourceKindFromFile(file);
	try {
		const bitmap = await createImageBitmap(file);
		try {
			return {ok: true, buffer: rasterizeBitmap(bitmap), kind};
		} finally {
			bitmap.close();
		}
	} catch {
		return {ok: false, message: DECODE_FAIL, kind};
	}
}

function rasterizeBitmap(bitmap: ImageBitmap): PixelBuffer {
	const {width, height} = bitmap;
	if (typeof OffscreenCanvas !== "undefined") {
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error(DECODE_FAIL);
		ctx.drawImage(bitmap, 0, 0);
		const imageData = ctx.getImageData(0, 0, width, height);
		return {data: imageData.data, width, height};
	}
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error(DECODE_FAIL);
	ctx.drawImage(bitmap, 0, 0);
	const imageData = ctx.getImageData(0, 0, width, height);
	return {data: imageData.data, width, height};
}
