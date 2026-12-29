import {pdfjs} from "react-pdf";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;
export type Source = {
	name: string;
	pages: number;
	render: (page: number) => Promise<Blob>;
	close: () => void;
};

// Rasterize only the selected pages. The original PDF and its metadata stay in this document.
function surface(width: number, height: number, scale: number) {
	const ratio = Math.min(scale, 3072 / Math.max(width, height), Math.sqrt(5_000_000 / (width * height)));
	const canvas = document.createElement("canvas");
	canvas.width = Math.max(1, Math.round(width * ratio));
	canvas.height = Math.max(1, Math.round(height * ratio));
	return {canvas, ratio};
}

function encode(canvas: HTMLCanvasElement) {
	return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
		if (!blob || blob.type !== "image/jpeg" || !blob.size || blob.size > 8 * 1024 * 1024) {
			reject(new Error("图片编码失败，请缩小图片后重试"));
		} else resolve(blob);
	}, "image/jpeg", .95));
}

export async function openSource(file: File): Promise<Source> {
	if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
		const task = pdfjs.getDocument({data: await file.arrayBuffer()});
		try {
			const pdf = await task.promise;
			return {
				name: file.name,
				pages: pdf.numPages,
				close: () => void task.destroy(),
				async render(number) {
					const page = await pdf.getPage(number);
					try {
						const {width, height} = page.getViewport({scale: 1});
						const {canvas, ratio} = surface(width, height, 2.5);
						await page.render({canvas, viewport: page.getViewport({scale: ratio})}).promise;
						return encode(canvas);
					} finally {
						page.cleanup();
					}
				},
			};
		} catch (e) {
			void task.destroy();
			throw e;
		}
	}
	const bitmap = await createImageBitmap(file);
	try {
		const {canvas} = surface(bitmap.width, bitmap.height, 1);
		const ctx = canvas.getContext("2d")!;
		ctx.fillStyle = "white";
		ctx.fillRect(0, 0, canvas.width, canvas.height);
		ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		const data = await encode(canvas);
		return {name: file.name, pages: 1, close: () => {}, render: async () => data};
	} finally {
		bitmap.close();
	}
}
