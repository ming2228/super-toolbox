import type {Rect} from "./annotations";
import {imageBlob, request} from "./api";
import {canvasOf} from "./stitch";

export type OcrLine = Rect & {text:string; confidence:number};
export type OcrCache = {lines?:readonly OcrLine[]};

export function mergeLineBreaks(text:string) {
	return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).reduce((out,line) =>
		out + (/[a-z0-9]$/i.test(out) && /^[a-z0-9]/i.test(line) ? " " : "") + line,"");
}

// Keep the PNG encoder and the native decoder bounded even for a very tall scroll capture.
export function ocrSlices(width:number,height:number) {
	if (width < 1 || width > 32768 || height < 1) throw Error("图片尺寸不支持文字识别");
	const limit = Math.min(32760,Math.floor(8_000_000/width));
	if (height <= limit) return [{y:0,height}];
	const pad = Math.min(96,Math.floor(limit/8));
	const count = Math.ceil(height/(limit-2*pad));
	return Array.from({length:count},(_,i) => {
		const y = Math.max(0,Math.floor(i*height/count)-pad);
		return {y,height:Math.min(height,Math.floor((i+1)*height/count)+pad)-y};
	});
}

// Only compare boxes in the seam. Repeated words on separate rows must survive.
function sameBox(a:OcrLine,b:OcrLine) {
	const dx = Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x);
	const dy = Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y);
	return dx > Math.min(a.width,b.width)*0.65 && dy > Math.min(a.height,b.height)*0.55;
}

export function appendOcrSlice(output:OcrLine[],lines:OcrLine[],y:number,previousEnd:number) {
	const seam = output.filter(line => line.y+line.height > y);
	for (const row of lines) {
		if (!row.text.trim()) continue;
		const line = {...row,y:row.y+y};
		const match = line.y < previousEnd && seam.find(item => sameBox(item,line));
		if (match) {
			// Prefer a complete detection over a partial line at the cut.
			if (match.y+match.height >= previousEnd-1 || (row.y > 1 && line.confidence > match.confidence)) {
				Object.assign(match,line);
			}
		} else if (line.y < previousEnd) {
			// A line missed by the first pass belongs in the seam, before later rows.
			const next = seam.find(item => item.y > line.y+line.height/2);
			if (next) output.splice(output.indexOf(next),0,line);
			else output.push(line);
		} else output.push(line);
	}
}

export async function recognizeCapture(canvas:HTMLCanvasElement,signal:AbortSignal,progress:(value:string) => void) {
	const {width,height} = canvas;
	const slices = ocrSlices(width,height);
	const output:OcrLine[] = [];
	let previousEnd = 0;
	for (const [index,slice] of slices.entries()) {
		signal.throwIfAborted();
		progress(slices.length > 1 ? `正在识别文字 · ${index+1} / ${slices.length}` : "正在识别文字…");
		const part = slices.length === 1 ? canvas : canvasOf(width,slice.height);
		if (part !== canvas) part.getContext("2d")!.drawImage(canvas,0,slice.y,width,slice.height,0,0,width,slice.height);
		const blob = await imageBlob(part,"png");
		if (part !== canvas) part.width = 0;
		signal.throwIfAborted();
		const {lines} = await (await request("ocr",blob,signal)).json() as {lines:OcrLine[]};
		signal.throwIfAborted();
		appendOcrSlice(output,lines,slice.y,previousEnd);
		previousEnd = slice.y+slice.height;
	}
	return output;
}
