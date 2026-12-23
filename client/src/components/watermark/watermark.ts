export type WatermarkLayer = {
	text: string;
	layout: "tile" | "stagger" | "single";
	position: number;
	angle: number;
	fontSize: number;
	bold: boolean;
	color: string;
	opacity: number;
	gapX: number;
	gapY: number;
	margin: number;
};

export type WatermarkOptions = {
	mode: "off" | "visible" | "hidden" | "both";
	visible: WatermarkLayer;
	hidden: WatermarkLayer;
};

const visible: WatermarkLayer = {
	text: "", layout: "stagger", position: 8, angle: -28, fontSize: 28, bold: false,
	color: "#808080", opacity: 32, gapX: 100, gapY: 80, margin: 20
};

export const defaultWatermark: WatermarkOptions = {
	mode: "off", visible,
	hidden: {...visible, color: "#ff00ff", fontSize: 24, opacity: 1.2, bold: true, angle: -18}
};

function numeric(value: unknown, fallback: number, min: number, max: number) {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function normalizeLayer(input: unknown, fallback: WatermarkLayer, hidden: boolean): WatermarkLayer {
	const layer = (input || {}) as Partial<WatermarkLayer>;
	return {
		text: typeof layer.text === "string" ? layer.text.slice(0, 120) : "",
		layout: layer.layout === "tile" || layer.layout === "single" ? layer.layout : "stagger",
		position: Math.round(numeric(layer.position, fallback.position, 0, 8)),
		fontSize: numeric(layer.fontSize, fallback.fontSize, 6, 512),
		angle: numeric(layer.angle, fallback.angle, -180, 180),
		opacity: numeric(layer.opacity, fallback.opacity, hidden ? 0.4 : 1, hidden ? 5 : 100),
		color: typeof layer.color === "string" && /^#[0-9a-f]{6}$/i.test(layer.color) ? layer.color : fallback.color,
		bold: typeof layer.bold === "boolean" ? layer.bold : fallback.bold,
		gapX: numeric(layer.gapX, fallback.gapX, 0, 4096),
		gapY: numeric(layer.gapY, fallback.gapY, 0, 4096),
		margin: numeric(layer.margin, fallback.margin, 0, 4096)
	};
}

export function normalizeWatermark(input: unknown): WatermarkOptions {
	const options = (input || {}) as Partial<WatermarkOptions>;
	const mode = options.mode;
	return {
		mode: mode === "both" || mode === "visible" || mode === "hidden" ? mode : "off",
		visible: normalizeLayer(options.visible, defaultWatermark.visible, false),
		hidden: normalizeLayer(options.hidden, defaultWatermark.hidden, true)
	};
}

function drawLayer(ctx: CanvasRenderingContext2D, layer: WatermarkLayer) {
	const text = layer.text.trim();
	if (!text) return;
	const {width, height} = ctx.canvas;
	const angle = layer.angle * Math.PI / 180;
	const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle));
	ctx.save();
	try {
		ctx.resetTransform();
		ctx.font = `${layer.bold ? "bold " : ""}${layer.fontSize}px sans-serif`;
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.fillStyle = layer.color;
		ctx.globalAlpha = layer.opacity / 100;
		const metrics = ctx.measureText(text);
		const w = Math.max(metrics.width, 2 * metrics.actualBoundingBoxLeft, 2 * metrics.actualBoundingBoxRight, 1);
		const h = Math.max(layer.fontSize * 1.2, 2 * metrics.actualBoundingBoxAscent, 2 * metrics.actualBoundingBoxDescent);
		const boxWidth = w * cos + h * sin, boxHeight = h * cos + w * sin;
		const single = layer.layout === "single";
		const margin = single ? Math.min(layer.margin, width / 4, height / 4) : 0;
		// Scale the central stamp to stay readable even on a small crop.
		const scale = Math.min(1, (width - margin * 2) / boxWidth, (height - margin * 2) / boxHeight);
		if (single) {
			const dx = margin + boxWidth * scale / 2, dy = margin + boxHeight * scale / 2;
			ctx.translate(dx + (width / 2 - dx) * (layer.position % 3), dy + (height / 2 - dy) * Math.floor(layer.position / 3));
			ctx.rotate(angle);
			ctx.scale(scale, scale);
			ctx.fillText(text, 0, 0);
			return;
		}
		ctx.translate(width / 2, height / 2);
		ctx.rotate(angle);
		// Limit stamp density and skip rows outside the rotated image on very long screenshots.
		const stepX = Math.max(16, w * scale + layer.gapX), stepY = Math.max(16, h * scale + layer.gapY);
		const rows = Math.ceil((height * cos + width * sin) / (2 * stepY));
		const cols = Math.ceil((width * cos + height * sin) / (2 * stepX));
		ctx.scale(scale, scale);
		for (let row = -rows; row <= rows; row++) {
			const shift = layer.layout === "stagger" && row % 2 ? 0.5 : 0;
			for (let col = -cols; col <= cols; col++) {
				const x = (col + shift) * stepX, y = row * stepY;
				if (Math.abs(x * Math.cos(angle) - y * Math.sin(angle)) > (width + boxWidth * scale) / 2 ||
					Math.abs(x * Math.sin(angle) + y * Math.cos(angle)) > (height + boxHeight * scale) / 2) continue;
				ctx.fillText(text, x / scale, y / scale);
			}
		}
	} finally {
		ctx.restore();
	}
}

export function drawWatermark(ctx: CanvasRenderingContext2D, options: WatermarkOptions) {
	const {mode, visible, hidden} = normalizeWatermark(options);
	if (!ctx.canvas.width || !ctx.canvas.height) return;
	if (mode === "visible" || mode === "both") drawLayer(ctx, visible);
	if (mode === "hidden" || mode === "both") drawLayer(ctx, hidden);
}
