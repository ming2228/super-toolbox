import {liteAdaptor} from "mathjax-full/js/adaptors/liteAdaptor.js";
import {RegisterHTMLHandler} from "mathjax-full/js/handlers/html.js";
import {mathjax} from "mathjax-full/js/mathjax.js";
import {TeX} from "mathjax-full/js/input/tex.js";
import "mathjax-full/js/input/tex/ams/AmsConfiguration.js";
import "mathjax-full/js/input/tex/boldsymbol/BoldsymbolConfiguration.js";
import {SVG} from "mathjax-full/js/output/svg.js";

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);

export function renderFormula(source: string) {
	let tex = source.trim().replace(/^```(?:latex|tex|math)?\s*([\s\S]*?)\s*```$/i, "$1");
	for (const [open, close] of [["$$", "$$"], ["\\[", "\\]"], ["\\(", "\\)"], ["$", "$"]]) {
		if (tex.startsWith(open) && tex.endsWith(close) && tex.length >= open.length + close.length) {
			tex = tex.slice(open.length, -close.length).trim();
			break;
		}
	}
	if (!tex) throw new Error("请输入公式");
	if (tex.length > 8192) throw new Error("公式过长，请分段预览");

	// Keep untrusted OCR isolated from the page and other formulas. No HTML, URLs or package loading.
	const doc = mathjax.document("", {
		InputJax: new TeX({
			packages: ["base", "ams", "boldsymbol"],
			formatError: (_jax: unknown, error: Error) => { throw new Error(error.message); },
		}),
		OutputJax: new SVG({fontCache: "none"}),
	});
	const node = doc.convert(tex, {display: true});
	const svg = adaptor.tags(node, "svg")[0];
	if (!svg || adaptor.tags(svg, "a").length) throw new Error("不支持此公式");
	const [, , w, h] = String(adaptor.getAttribute(svg, "viewBox")).split(/\s+/).map(Number);
	if (!(w > 0 && h > 0 && w < 1e7 && h < 1e7)) throw new Error("公式尺寸异常");
	const scale = Math.min(0.024, 4096 / Math.max(w, h), Math.sqrt(4000000 / (w * h)));
	const width = Math.ceil(w * scale), height = Math.ceil(h * scale);
	adaptor.setAttribute(svg, "width", width);
	adaptor.setAttribute(svg, "height", height);
	adaptor.setAttribute(svg, "color", "#141414");
	return {svg: adaptor.outerHTML(svg), width, height};
}

export async function rasterizeFormula(url: string) {
	const image = new Image();
	image.src = url;
	await image.decode();
	const canvas = document.createElement("canvas");
	canvas.width = image.naturalWidth * 2 + 48;
	canvas.height = image.naturalHeight * 2 + 48;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("无法创建画布");
	ctx.fillStyle = "white";
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.drawImage(image, 24, 24, canvas.width - 48, canvas.height - 48);
	return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
		if (blob) resolve(blob);
		else reject(new Error("PNG 导出失败"));
	}, "image/png"));
}
