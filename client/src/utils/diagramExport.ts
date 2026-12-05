import {diagramFile, type DiagramDocument, type FlowConnection, type FlowHandle} from "../../../shared/diagram.ts";

export type DiagramExportFormat = "json" | "svg" | "png" | "webp" | "pdf";

type Projection = {x: (screenX: number) => number; y: (screenY: number) => number; zoom: number};
type DiagramBounds = {x: number; y: number; width: number; height: number};
const padding = 28;
const nodeVerticalPadding = 8;
const edgeColor = "#6686ae";

function xml(value: string): string {
	return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "")
		.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function textLines(element: HTMLElement, project: Projection): string {
	const node = element.firstChild;
	if (!(node instanceof Text)) return "";
	const {data} = node;
	const range = document.createRange();
	const style = getComputedStyle(element);
	const attributes = `font-family="${xml(style.fontFamily)}" font-size="${parseFloat(style.fontSize)}" font-weight="${style.fontWeight}" fill="${xml(style.color)}"`;
	const output: string[] = [];
	let offset = 0;
	for (const paragraph of data.split("\n")) {
		let cursor = offset;
		const end = offset + paragraph.length;
		// DOM ranges let the export use the same wrapping and alignment as the rendered node.
		const boundaries = [offset];
		for (const char of paragraph) boundaries.push(boundaries.at(-1)! + char.length);
		let first = 0;
		while (cursor < end) {
			range.setStart(node, cursor);
			range.setEnd(node, boundaries[first + 1]!);
			const line = range.getBoundingClientRect();
			let low = first + 1;
			let high = boundaries.length - 1;
			while (low < high) {
				const middle = Math.ceil((low + high) / 2);
				range.setEnd(node, boundaries[middle]!);
				if (range.getBoundingClientRect().bottom <= line.bottom + 0.5) low = middle;
				else high = middle - 1;
			}
			range.setEnd(node, boundaries[low]!);
			const rect = range.getBoundingClientRect();
			const text = xml(data.slice(cursor, boundaries[low]!));
			output.push(`<text x="${project.x(rect.left)}" y="${project.y(rect.top)}" dominant-baseline="text-before-edge" xml:space="preserve" ${attributes}>${text}</text>`);
			first = low;
			cursor = boundaries[low]!;
		}
		offset = end + 1;
	}
	return output.join("");
}

function pointOnNodeBorder(node: DiagramBounds, side: FlowHandle, {x, y}: DOMPoint) {
	switch (side) {
		case "top": return {x, y: node.y};
		case "right": return {x: node.x + node.width, y};
		case "bottom": return {x, y: node.y + node.height};
		case "left": return {x: node.x, y};
	}
}

function attachFlowPath(path: SVGPathElement, d: string, edge: FlowConnection, nodeBounds: ReadonlyMap<string, DiagramBounds>): string {
	const source = nodeBounds.get(edge.source);
	const target = nodeBounds.get(edge.target);
	if (!source || !target || !d.startsWith("M")) return d;
	const start = pointOnNodeBorder(source, edge.sourceHandle, path.getPointAtLength(0));
	const end = pointOnNodeBorder(target, edge.targetHandle, path.getPointAtLength(path.getTotalLength()));
	// Keep the smooth-step bends and bridge the gaps left by the editor's circular handles.
	return `M${start.x} ${start.y}L${d.slice(1)}L${end.x} ${end.y}`;
}

function diagramSvg(canvas: HTMLElement, diagram: DiagramDocument): {markup: string; width: number; height: number} {
	const viewport = canvas.querySelector<HTMLElement>(".react-flow__viewport");
	if (!viewport) throw new Error("画布还未加载完成");
	const flowRect = viewport.getBoundingClientRect();
	const zoom = new DOMMatrixReadOnly(getComputedStyle(viewport).transform).a;
	const project = {x: (x: number) => (x - flowRect.left) / zoom, y: (y: number) => (y - flowRect.top) / zoom, zoom};
	const bounds: DiagramBounds[] = [];
	const nodeBounds = new Map<string, DiagramBounds>();
	const flowEdges = new Map(diagram.kind === "flowchart" ? diagram.flow.edges.map((edge) => [edge.id, edge] as const) : []);
	const nodes = Array.from(viewport.querySelectorAll<HTMLElement>(".react-flow__node .mind-map-topic"), (node) => {
		const rect = node.getBoundingClientRect();
		const style = getComputedStyle(node);
		const paddingTop = parseFloat(style.paddingTop);
		const paddingBottom = parseFloat(style.paddingBottom);
		const renderedHeight = rect.height / zoom;
		const height = Math.max(parseFloat(style.minHeight) || 0, renderedHeight - paddingTop - paddingBottom + 2 * nodeVerticalPadding);
		const x = project.x(rect.left);
		// Keep the node center fixed so the exported paths still meet the same side anchors.
		const y = project.y(rect.top) + (renderedHeight - height) / 2;
		const width = rect.width / zoom;
		const box = {x, y, width, height};
		bounds.push(box);
		const id = node.closest<HTMLElement>(".react-flow__node")?.dataset.id;
		if (id) nodeBounds.set(id, box);
		const contentProject = {...project, y: (top: number) => project.y(top) + (paddingBottom - paddingTop) / 2};
		const separators = Array.from(node.querySelectorAll<HTMLElement>(".mind-map-comment"), (comment) => {
			const rect = comment.getBoundingClientRect();
			const color = getComputedStyle(comment).borderTopColor;
			return `<path d="M${project.x(rect.left)} ${contentProject.y(rect.top)} h${rect.width / zoom}" stroke="${xml(color)}"/>`;
		}).join("");
		const texts = Array.from(node.querySelectorAll<HTMLElement>(".mind-map-node-text"), (text) => textLines(text, contentProject)).join("");
		return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${parseFloat(style.borderRadius)}" fill="${xml(style.backgroundColor)}" stroke="${xml(style.borderTopColor)}" stroke-width="${parseFloat(style.borderTopWidth)}"/>${separators}${texts}`;
	});
	const paths = Array.from(viewport.querySelectorAll<SVGPathElement>(".react-flow__edge-path"), (path) => {
		const {x, y, width, height} = path.getBBox();
		bounds.push({x, y, width, height});
		const style = getComputedStyle(path);
		const arrow = path.hasAttribute("marker-end");
		const stroke = arrow ? edgeColor : style.stroke;
		const edge = flowEdges.get(path.id);
		const d = path.getAttribute("d") ?? "";
		const exportedPath = edge ? attachFlowPath(path, d, edge, nodeBounds) : d;
		return `<path d="${xml(exportedPath)}" fill="none" stroke="${xml(stroke)}" stroke-width="${arrow ? 1.6 : parseFloat(style.strokeWidth)}"${arrow ? ' marker-end="url(#arrow)"' : ""}/>`;
	});
	if (!bounds.length) throw new Error("画布中还没有节点");
	const x = Math.floor(Math.min(...bounds.map((item) => item.x)) - padding);
	const y = Math.floor(Math.min(...bounds.map((item) => item.y)) - padding);
	const width = Math.ceil(Math.max(...bounds.map((item) => item.x + item.width)) + padding - x);
	const height = Math.ceil(Math.max(...bounds.map((item) => item.y + item.height)) + padding - y);
	if (![x, y, width, height].every(Number.isFinite)) throw new Error("画布坐标无效");
	const markup = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${x} ${y} ${width} ${height}">`
		+ `<defs><marker id="arrow" viewBox="0 0 10 10" markerWidth="7" markerHeight="7" refX="10" refY="5" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 Z" fill="${edgeColor}"/></marker></defs>`
		+ `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="#10151c"/>${paths.join("")}${nodes.join("")}</svg>`;
	return {markup, width, height};
}

async function rasterize(svg: string, width: number, height: number, type: "image/png" | "image/webp"): Promise<Blob> {
	const url = URL.createObjectURL(new Blob([svg], {type: "image/svg+xml;charset=utf-8"}));
	try {
		const image = new Image();
		image.src = url;
		await image.decode();
		const scale = Math.min(2, 8192 / Math.max(width, height), Math.sqrt(24_000_000 / (width * height)));
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(width * scale));
		canvas.height = Math.max(1, Math.round(height * scale));
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("无法生成图片");
		ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
		return await new Promise<Blob>((resolve, reject) => {
			canvas.toBlob((blob) => {
				if (blob?.type === type) resolve(blob);
				else reject(new Error("当前浏览器无法生成所选图片格式"));
			}, type, 0.94);
		});
	} finally {
		URL.revokeObjectURL(url);
	}
}

export async function exportDiagram(
	document: DiagramDocument, canvas: HTMLElement | null, format: DiagramExportFormat, includeJson = false
): Promise<Blob> {
	if (format === "json") return new Blob([JSON.stringify(diagramFile(document), null, 2) + "\n"], {type: "application/json"});
	if (!canvas) throw new Error("画布还未加载完成");
	const {markup, width, height} = diagramSvg(canvas, document);
	if (format === "svg") return new Blob([markup], {type: "image/svg+xml;charset=utf-8"});
	const picture = await rasterize(markup, width, height, format === "webp" ? "image/webp" : "image/png");
	if (format !== "pdf") return picture;
	const {AFRelationship, PDFDocument} = await import("pdf-lib");
	const pdf = await PDFDocument.create();
	pdf.setTitle(document.name);
	const image = await pdf.embedPng(await picture.arrayBuffer());
	const scale = Math.min(0.75, 14400 / Math.max(width, height));
	const pageWidth = Math.max(1, width * scale);
	const pageHeight = Math.max(1, height * scale);
	const page = pdf.addPage([pageWidth, pageHeight]);
	page.drawImage(image, {x: 0, y: 0, width: pageWidth, height: pageHeight});
	if (includeJson) await pdf.attach(new TextEncoder().encode(JSON.stringify(diagramFile(document), null, 2) + "\n"), "diagram.json", {
		mimeType: "application/json", description: "Editable diagram source", afRelationship: AFRelationship.Source
	});
	return new Blob([new Uint8Array(await pdf.save())], {type: "application/pdf"});
}

export function downloadDiagramFile(blob: Blob, name: string) {
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-");
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}
