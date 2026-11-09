import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {prepareImageExportCanvas, transparentContentBounds} from "./imageToolsExport.ts";
import type {ExportFormat} from "./imageToolsTypes.ts";

type Rgba = [number, number, number, number];

/** A small pixel-backed canvas with source-over blending, without a browser dependency. */
class PixelCanvas {
	private canvasWidth: number;
	private canvasHeight: number;
	data: Uint8ClampedArray;
	readError = false;

	constructor(width = 1, height = 1) {
		this.canvasWidth = width;
		this.canvasHeight = height;
		this.data = new Uint8ClampedArray(width * height * 4);
	}

	get width() { return this.canvasWidth; }
	set width(value: number) { this.canvasWidth = value; this.reset(); }
	get height() { return this.canvasHeight; }
	set height(value: number) { this.canvasHeight = value; this.reset(); }
	private reset() { this.data = new Uint8ClampedArray(this.width * this.height * 4); }
	get canvas() { return this as unknown as HTMLCanvasElement; }
	getContext(kind: string) { return kind === "2d" ? this.context : null; }
	setPixel(x: number, y: number, rgba: Rgba) { this.data.set(rgba, (y * this.width + x) * 4); }
	pixel(x: number, y: number): Rgba {
		return Array.from(this.data.slice((y * this.width + x) * 4, (y * this.width + x + 1) * 4)) as Rgba;
	}

	private context = {
		fillStyle: "#000000",
		getImageData: (x: number, y: number, width: number, height: number) => {
			if (this.readError) throw new Error("Pixel read was not needed");
			const data = new Uint8ClampedArray(width * height * 4);
			for (let row = 0; row < height; row++) {
				for (let col = 0; col < width; col++) data.set(this.pixel(x + col, y + row), (row * width + col) * 4);
			}
			return {data, width, height};
		},
		fillRect: (x: number, y: number, width: number, height: number) => {
			const hex = this.context.fillStyle.replace("#", "");
			assert.match(hex, /^[0-9a-f]{6}$/i);
			const rgba: Rgba = [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16), 255];
			for (let row = y; row < y + height; row++) {
				for (let col = x; col < x + width; col++) this.setPixel(col, row, rgba);
			}
		},
		drawImage: (source: PixelCanvas, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number) => {
			assert.equal(dw, sw, "Export must not scale the crop");
			assert.equal(dh, sh, "Export must not scale the crop");
			for (let row = 0; row < sh; row++) {
				for (let col = 0; col < sw; col++) {
					const src = source.pixel(sx + col, sy + row);
					const dst = this.pixel(dx + col, dy + row);
					const sourceAlpha = src[3] / 255;
					const destinationAlpha = dst[3] / 255;
					const alpha = sourceAlpha + destinationAlpha * (1 - sourceAlpha);
					const out: Rgba = [0, 0, 0, Math.round(alpha * 255)];
					for (let channel = 0; channel < 3; channel++) {
						out[channel] = alpha ? Math.round((src[channel] * sourceAlpha + dst[channel] * destinationAlpha * (1 - sourceAlpha)) / alpha) : 0;
					}
					this.setPixel(dx + col, dy + row, out);
				}
			}
		}
	};
}

const createCanvas = () => new PixelCanvas().canvas;
const pixels = (canvas: HTMLCanvasElement) => canvas as unknown as PixelCanvas;

describe("transparentContentBounds", () => {
	it("ignores fully transparent RGB and includes every nonzero alpha edge", () => {
		const source = new PixelCanvas(6, 5);
		source.setPixel(5, 4, [255, 0, 0, 0]);
		source.setPixel(1, 1, [100, 100, 100, 1]);
		source.setPixel(4, 3, [10, 20, 30, 255]);
		assert.deepEqual(transparentContentBounds(source), {x: 1, y: 1, width: 4, height: 3});
	});

	it("returns null for an entirely transparent image", () => {
		assert.equal(transparentContentBounds(new PixelCanvas(3, 2)), null);
	});
});

describe("prepareImageExportCanvas", () => {
	for(const [side,width,height,contentX,contentY] of [
		["top",7,5,2,0],["bottom",7,4,2,1],["left",5,6,0,1],["right",5,6,2,1]
	] as const) {
		it(`trims only the selected ${side} transparent edge`,()=>{
			const source=new PixelCanvas(7,6);source.setPixel(2,1,[10,20,30,128]);source.setPixel(4,3,[40,50,60,255]);
			const result=prepareImageExportCanvas(source.canvas,{format:'png',jpegMatte:'#ffffff',trimTransparent:true,trimTransparentSides:{top:side==='top',bottom:side==='bottom',left:side==='left',right:side==='right'}},createCanvas);
			assert.deepEqual([result.width,result.height],[width,height]);
			assert.deepEqual(pixels(result).pixel(contentX,contentY),[10,20,30,128]);
			assert.deepEqual([source.width,source.height],[7,6]);
		});
	}
	it("supports selected edges before applying the JPEG matte",()=>{
		const source=new PixelCanvas(7,6);source.setPixel(2,1,[200,100,0,128]);source.setPixel(4,3,[0,0,0,255]);
		const result=prepareImageExportCanvas(source.canvas,{format:'jpeg',jpegMatte:'#ffffff',trimTransparent:true,trimTransparentSides:{top:true,bottom:false,left:true,right:false}},createCanvas);
		assert.deepEqual([result.width,result.height],[5,5]);
		assert.deepEqual(pixels(result).pixel(0,0),[227,177,127,255]);
		assert.deepEqual(pixels(result).pixel(4,4),[255,255,255,255]);
	});
	it("keeps the full canvas when no trim directions are selected, including a blank canvas",()=>{
		const source=new PixelCanvas(4,3);source.readError=true;
		const trimTransparentSides={top:false,bottom:false,left:false,right:false};
		assert.equal(prepareImageExportCanvas(source.canvas,{format:'png',jpegMatte:'#ffffff',trimTransparent:true,trimTransparentSides},createCanvas),source.canvas);
		const jpeg=prepareImageExportCanvas(source.canvas,{format:'jpeg',jpegMatte:'#ffffff',trimTransparent:true,trimTransparentSides},createCanvas);
		assert.deepEqual([jpeg.width,jpeg.height],[4,3]);assert.deepEqual(pixels(jpeg).pixel(0,0),[255,255,255,255]);
	});
	for (const format of ["png", "webp"] satisfies ExportFormat[]) {
		it(`keeps the full original ${format} canvas and alpha when transparent trimming is off`, () => {
			const source = new PixelCanvas(5, 4);
			source.setPixel(2, 2, [10, 20, 30, 128]);
			source.readError = true;
			const result = prepareImageExportCanvas(source.canvas, {format, jpegMatte: "#ffffff", trimTransparent: false}, () => {
				throw new Error("Untrimmed alpha exports need no new canvas");
			});
			assert.equal(result, source.canvas);
			assert.deepEqual([result.width, result.height], [5, 4]);
			assert.deepEqual(pixels(result).pixel(2, 2), [10, 20, 30, 128]);
			assert.deepEqual(pixels(result).pixel(0, 0), [0, 0, 0, 0]);
		});

		it(`trims only transparent outer edges for ${format}, preserving holes and partial alpha`, () => {
			const source = new PixelCanvas(5, 5);
			source.setPixel(1, 1, [20, 40, 60, 1]);
			source.setPixel(3, 3, [80, 100, 120, 255]);
			const result = prepareImageExportCanvas(source.canvas, {format, jpegMatte: "#ffffff", trimTransparent: true}, createCanvas);
			assert.deepEqual([result.width, result.height], [3, 3]);
			assert.deepEqual(pixels(result).pixel(0, 0), [20, 40, 60, 1]);
			assert.deepEqual(pixels(result).pixel(1, 1), [0, 0, 0, 0]);
			assert.deepEqual(pixels(result).pixel(2, 2), [80, 100, 120, 255]);
		});
	}

	it("fills JPEG transparency with a custom matte and blends partially transparent pixels over it", () => {
		const source = new PixelCanvas(3, 2);
		source.setPixel(1, 1, [200, 100, 0, 128]);
		source.readError = true;
		const result = prepareImageExportCanvas(source.canvas, {format: "jpeg", jpegMatte: "#14283c", trimTransparent: false}, createCanvas);
		assert.notEqual(result, source.canvas);
		assert.deepEqual([result.width, result.height], [3, 2]);
		assert.deepEqual(pixels(result).pixel(0, 0), [20, 40, 60, 255]);
		assert.deepEqual(pixels(result).pixel(1, 1), [110, 70, 30, 255]);
	});

	it("calculates JPEG trim bounds before adding the opaque matte", () => {
		const source = new PixelCanvas(5, 5);
		source.setPixel(1, 1, [200, 100, 0, 128]);
		source.setPixel(3, 3, [0, 0, 0, 255]);
		const original = new Uint8ClampedArray(source.data);
		const result = prepareImageExportCanvas(source.canvas, {format: "jpeg", jpegMatte: "#ffffff", trimTransparent: true}, createCanvas);
		assert.deepEqual([result.width, result.height], [3, 3]);
		assert.deepEqual(pixels(result).pixel(0, 0), [227, 177, 127, 255]);
		assert.deepEqual(pixels(result).pixel(1, 1), [255, 255, 255, 255]);
		assert.deepEqual(pixels(result).pixel(2, 2), [0, 0, 0, 255]);
		assert.deepEqual([source.width, source.height], [5, 5]);
		assert.deepEqual(source.data, original);
	});

	it("keeps an opaque project background at its original dimensions when trimming", () => {
		const source = new PixelCanvas(3, 2);
		for (let y = 0; y < 2; y++) {
			for (let x = 0; x < 3; x++) source.setPixel(x, y, [12, 34, 56, 255]);
		}
		const result = prepareImageExportCanvas(source.canvas, {format: "png", jpegMatte: "#ffffff", trimTransparent: true}, createCanvas);
		assert.deepEqual([result.width, result.height], [3, 2]);
		assert.deepEqual(pixels(result).pixel(0, 0), [12, 34, 56, 255]);
		assert.deepEqual(pixels(result).pixel(2, 1), [12, 34, 56, 255]);
	});

	it("rejects fully transparent trimming for every format before creating an output canvas", () => {
		for (const format of ["png", "webp", "jpeg"] satisfies ExportFormat[]) {
			assert.throws(() => prepareImageExportCanvas(new PixelCanvas(4, 3).canvas,
				{format, jpegMatte: "#ffffff", trimTransparent: true}, () => {
					throw new Error("Blank trim must fail before output allocation");
				}), /画布内容完全透明.*关闭裁切透明区域/);
		}
	});
});
