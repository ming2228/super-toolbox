import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {
	Button,
	Checkbox,
	Flex,
	InputNumber,
	Select,
	Slider,
	Space,
	Switch,
	Typography,
	message
} from "antd";
import {ExpandOutlined, UploadOutlined, ZoomInOutlined, ZoomOutOutlined} from "@ant-design/icons";
import {createDefaultImageOps, sourceKindFromFile, type ImageOps, type PixelBuffer} from "../utils/imageToolsTypes.ts";
import {exportDownloadFileName} from "../utils/imageToolsExportName.ts";
import {createImageComputeScheduler, type ApplyImageOpsFn} from "../utils/imageToolsCompute.ts";
import {createWasmApply, createWorkerApply} from "../utils/imageToolsRuntime.ts";
import {decodeImageFile} from "../utils/imageToolsDecode.ts";
import {startBrowserDownload} from "../utils/utils.ts";
import {cropRectFromDrag, invalidateOnImageSwitch, scaleOpsForPreview, setCurrentId} from "../utils/imageToolsList.ts";

type ImageToolItem = {
	id: string;
	name: string;
	kind: ReturnType<typeof sourceKindFromFile>;
	source: PixelBuffer | null;
	decodeError?: string;
	ops: ImageOps;
};

type ViewState = {zoom: number; panX: number; panY: number};

const PREVIEW_MAX_EDGE = 1600;
const APPLY_DEBOUNCE_MS = 120;
const ACCEPT =
	"image/jpeg,image/png,image/webp,image/gif,image/bmp,image/tiff,.jpg,.jpeg,.png,.webp,.gif,.bmp,.tif,.tiff";

function downscaleForPreview(src: PixelBuffer, maxEdge: number): {buffer: PixelBuffer; scale: number} {
	const edge = Math.max(src.width, src.height);
	if (edge <= maxEdge || src.width < 1 || src.height < 1) return {buffer: src, scale: 1};
	const scale = maxEdge / edge;
	const w = Math.max(1, Math.round(src.width * scale));
	const h = Math.max(1, Math.round(src.height * scale));
	const dst: PixelBuffer = {data: new Uint8ClampedArray(w * h * 4), width: w, height: h};
	for (let y = 0; y < h; y++) {
		const sy = Math.min(src.height - 1, Math.floor((y * src.height) / h));
		for (let x = 0; x < w; x++) {
			const sx = Math.min(src.width - 1, Math.floor((x * src.width) / w));
			const si = (sy * src.width + sx) * 4;
			const di = (y * w + x) * 4;
			dst.data[di] = src.data[si];
			dst.data[di + 1] = src.data[si + 1];
			dst.data[di + 2] = src.data[si + 2];
			dst.data[di + 3] = src.data[si + 3];
		}
	}
	return {buffer: dst, scale};
}

function previewOps(ops: ImageOps, cropActive: boolean): ImageOps {
	if (!cropActive) return ops;
	return {
		...ops,
		crop: null,
		rotateQuarterTurns: 0,
		flipH: false,
		flipV: false,
		resize: {mode: "none"}
	};
}

function applyKey(ops: ImageOps, cropActive: boolean): string {
	const next = previewOps(ops, cropActive);
	const {export: _export, ...rest} = next;
	return JSON.stringify(rest);
}

function fitView(canvasW: number, canvasH: number, imgW: number, imgH: number): ViewState {
	if (imgW < 1 || imgH < 1 || canvasW < 1 || canvasH < 1) return {zoom: 1, panX: 0, panY: 0};
	const pad = 16;
	const zoom = Math.max(0.05, Math.min((canvasW - pad * 2) / imgW, (canvasH - pad * 2) / imgH));
	return {zoom, panX: (canvasW - imgW * zoom) / 2, panY: (canvasH - imgH * zoom) / 2};
}

function canvasPoint(canvas: HTMLCanvasElement, clientX: number, clientY: number): {x: number; y: number} {
	const rect = canvas.getBoundingClientRect();
	return {
		x: ((clientX - rect.left) * canvas.width) / Math.max(rect.width, 1),
		y: ((clientY - rect.top) * canvas.height) / Math.max(rect.height, 1)
	};
}

function toImagePoint(pt: {x: number; y: number}, view: ViewState): {x: number; y: number} {
	return {x: (pt.x - view.panX) / view.zoom, y: (pt.y - view.panY) / view.zoom};
}

function exportQuality(ops: ImageOps): number | undefined {
	if (ops.export.format === "jpeg") return ops.export.jpegQuality / 100;
	if (ops.export.format === "webp") return ops.export.webpLossless ? 1 : ops.export.webpQuality / 100;
	return undefined;
}

function exportMime(format: ImageOps["export"]["format"]): string {
	if (format === "jpeg") return "image/jpeg";
	if (format === "png") return "image/png";
	return "image/webp";
}

function bufferToImageData(buf: PixelBuffer): ImageData | null {
	if (buf.width < 1 || buf.height < 1) return null;
	return new ImageData(new Uint8ClampedArray(buf.data), buf.width, buf.height);
}

export default function ImageToolsPage() {
	const [items, setItems] = useState<ImageToolItem[]>([]);
	const [currentId, setCurrentIdState] = useState("");
	const [preview, setPreview] = useState<PixelBuffer | null>(null);
	const [lastApply, setLastApply] = useState({width: 0, height: 0});
	const [cropActive, setCropActive] = useState(false);
	const [view, setView] = useState<ViewState>({zoom: 1, panX: 0, panY: 0});
	const [dragOver, setDragOver] = useState(false);
	const [saving, setSaving] = useState(false);
	const [draftCrop, setDraftCrop] = useState<{x: number; y: number; width: number; height: number} | null>(null);
	const [computeReady, setComputeReady] = useState(false);

	const schedulerRef = useRef<{apply: ApplyImageOpsFn} | null>(null);
	const applyGenRef = useRef(0);
	const viewRef = useRef(view);
	viewRef.current = view;
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const editorRef = useRef<HTMLDivElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const dragRef = useRef<
		| {type: "pan"; lastX: number; lastY: number}
		| {type: "crop"; startX: number; startY: number}
		| null
	>(null);
	const fitKeyRef = useRef("");
	const bitmapRef = useRef<ImageBitmap | null>(null);
	const draftCropRef = useRef(draftCrop);
	draftCropRef.current = draftCrop;

	const current = items.find((item) => item.id === currentId) ?? null;
	const ids = useMemo(() => items.map((item) => item.id), [items]);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const wasmApply = await createWasmApply();
			const workerApply = createWorkerApply();
			if (cancelled) return;
			schedulerRef.current = createImageComputeScheduler({
				wasmApply,
				workerApply,
				onFallback: () => message.warning("已改用后台计算")
			});
			setComputeReady(true);
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	const patchCurrentOps = useCallback((patch: (ops: ImageOps) => ImageOps) => {
		setItems((prev) =>
			prev.map((item) => (item.id === currentId ? {...item, ops: patch(item.ops)} : item))
		);
	}, [currentId]);

	const importFiles = useCallback(async (fileList: FileList | File[]) => {
		const files = Array.from(fileList);
		if (files.length === 0) return;
		let lastOk = "";
		const added: ImageToolItem[] = [];
		for (const file of files) {
			const kind = sourceKindFromFile(file);
			const decoded = await decodeImageFile(file);
			const id = crypto.randomUUID();
			if (decoded.ok) {
				added.push({
					id,
					name: file.name,
					kind: decoded.kind,
					source: decoded.buffer,
					ops: createDefaultImageOps(decoded.kind)
				});
				lastOk = id;
			} else {
				added.push({
					id,
					name: file.name,
					kind,
					source: null,
					decodeError: decoded.message,
					ops: createDefaultImageOps(kind)
				});
				message.error(file.name);
			}
		}
		setItems((prev) => [...prev, ...added]);
		if (lastOk) setCurrentIdState(lastOk);
	}, []);

	useEffect(() => {
		const next = invalidateOnImageSwitch(applyGenRef.current);
		applyGenRef.current = next.applyGen;
		setPreview(next.preview);
		setDraftCrop(next.draftCrop);
		dragRef.current = next.cropDrag;
	}, [currentId, current?.source]);

	useEffect(() => {
		if (!current || current.decodeError || !current.source) {
			applyGenRef.current += 1;
			setPreview(null);
			setLastApply({width: 0, height: 0});
			return;
		}
		const source = current.source;
		const ops = current.ops;
		const crop = cropActive;
		const key = applyKey(ops, crop);
		if (!computeReady || !schedulerRef.current) return;
		const timer = setTimeout(() => {
			void (async () => {
				const gen = ++applyGenRef.current;
				const apply = schedulerRef.current;
				if (!apply) return;
				try {
					const prepared = crop ? {buffer: source, scale: 1} : downscaleForPreview(source, PREVIEW_MAX_EDGE);
					const result = await apply.apply(prepared.buffer, scaleOpsForPreview(previewOps(ops, crop), prepared.scale));
					if (gen !== applyGenRef.current) return;
					setPreview(result);
					setLastApply({width: result.width, height: result.height});
				} catch (e) {
					if (gen !== applyGenRef.current) return;
					message.error(e instanceof Error ? e.message : "处理失败");
				}
			})();
		}, APPLY_DEBOUNCE_MS);
		return () => clearTimeout(timer);
		void key;
	}, [current, cropActive, computeReady]);

	useEffect(() => {
		const canvas = canvasRef.current;
		const editor = editorRef.current;
		if (!canvas || !editor) return;

		const paint = () => {
			const rect = editor.getBoundingClientRect();
			const dpr = window.devicePixelRatio || 1;
			const w = Math.max(1, Math.floor(rect.width * dpr));
			const h = Math.max(1, Math.floor(rect.height * dpr));
			if (canvas.width !== w || canvas.height !== h) {
				canvas.width = w;
				canvas.height = h;
			}
			const ctx = canvas.getContext("2d");
			if (!ctx) return;
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.clearRect(0, 0, canvas.width, canvas.height);
			const bmp = bitmapRef.current;
			if (!bmp) return;
			const v = viewRef.current;
			ctx.setTransform(v.zoom, 0, 0, v.zoom, v.panX, v.panY);
			ctx.imageSmoothingEnabled = false;
			ctx.drawImage(bmp, 0, 0);
			const crop = draftCrop ?? (cropActive ? current?.ops.crop : null);
			if (cropActive && crop) {
				ctx.save();
				ctx.setTransform(1, 0, 0, 1, 0, 0);
				const x = v.panX + crop.x * v.zoom;
				const y = v.panY + crop.y * v.zoom;
				const cw = crop.width * v.zoom;
				const ch = crop.height * v.zoom;
				ctx.fillStyle = "rgba(0,0,0,0.35)";
				ctx.fillRect(0, 0, canvas.width, canvas.height);
				ctx.clearRect(x, y, cw, ch);
				ctx.strokeStyle = "#1677ff";
				ctx.lineWidth = 1;
				ctx.strokeRect(x + 0.5, y + 0.5, cw, ch);
				ctx.restore();
			}
		};

		let raf = 0;
		const schedule = () => {
			cancelAnimationFrame(raf);
			raf = requestAnimationFrame(paint);
		};

		const ro = new ResizeObserver(schedule);
		ro.observe(editor);
		schedule();
		return () => {
			ro.disconnect();
			cancelAnimationFrame(raf);
		};
	}, [preview, cropActive, current?.ops.crop, draftCrop, view]);

	useEffect(() => {
		let cancelled = false;
		const prev = bitmapRef.current;
		bitmapRef.current = null;
		if (prev) prev.close();
		if (!preview || preview.width < 1 || preview.height < 1) return;
		const imageData = bufferToImageData(preview);
		if (!imageData) return;
		void createImageBitmap(imageData).then((bmp) => {
			if (cancelled) {
				bmp.close();
				return;
			}
			bitmapRef.current = bmp;
			const canvas = canvasRef.current;
			if (!canvas) return;
			const key = `${currentId}:${preview.width}x${preview.height}:${cropActive}`;
			if (fitKeyRef.current !== key) {
				fitKeyRef.current = key;
				const next = fitView(canvas.width, canvas.height, preview.width, preview.height);
				setView(next);
				viewRef.current = next;
			} else {
				setView((v) => ({...v}));
			}
		});
		return () => {
			cancelled = true;
		};
	}, [preview, currentId, cropActive]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			const pt = canvasPoint(canvas, e.clientX, e.clientY);
			const v = viewRef.current;
			const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
			const zoom = Math.min(32, Math.max(0.05, v.zoom * factor));
			const img = toImagePoint(pt, v);
			const next = {zoom, panX: pt.x - img.x * zoom, panY: pt.y - img.y * zoom};
			viewRef.current = next;
			setView(next);
		};
		canvas.addEventListener("wheel", onWheel, {passive: false});
		return () => canvas.removeEventListener("wheel", onWheel);
	}, []);

	const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const canvas = canvasRef.current;
		if (!canvas || !preview) return;
		canvas.setPointerCapture(e.pointerId);
		const pt = canvasPoint(canvas, e.clientX, e.clientY);
		if (cropActive) {
			const img = toImagePoint(pt, viewRef.current);
			dragRef.current = {type: "crop", startX: img.x, startY: img.y};
			setDraftCrop(null);
		} else {
			dragRef.current = {type: "pan", lastX: pt.x, lastY: pt.y};
		}
	};

	const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const drag = dragRef.current;
		const canvas = canvasRef.current;
		if (!drag || !canvas || !preview) return;
		const pt = canvasPoint(canvas, e.clientX, e.clientY);
		if (drag.type === "pan") {
			const next = {
				...viewRef.current,
				panX: viewRef.current.panX + (pt.x - drag.lastX),
				panY: viewRef.current.panY + (pt.y - drag.lastY)
			};
			drag.lastX = pt.x;
			drag.lastY = pt.y;
			viewRef.current = next;
			setView(next);
			return;
		}
		const img = toImagePoint(pt, viewRef.current);
		setDraftCrop(cropRectFromDrag(drag.startX, drag.startY, img.x, img.y, preview.width, preview.height));
	};

	const onPointerUp = () => {
		const drag = dragRef.current;
		dragRef.current = null;
		const crop = draftCropRef.current;
		if (drag?.type === "crop" && crop) {
			patchCurrentOps((ops) => ({...ops, crop}));
		}
		setDraftCrop(null);
	};

	const zoomBy = (factor: number) => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const v = viewRef.current;
		const zoom = Math.min(32, Math.max(0.05, v.zoom * factor));
		const cx = canvas.width / 2;
		const cy = canvas.height / 2;
		const img = toImagePoint({x: cx, y: cy}, v);
		const next = {zoom, panX: cx - img.x * zoom, panY: cy - img.y * zoom};
		viewRef.current = next;
		setView(next);
	};

	const resetView = () => {
		const canvas = canvasRef.current;
		if (!canvas || !preview) return;
		const next = fitView(canvas.width, canvas.height, preview.width, preview.height);
		viewRef.current = next;
		setView(next);
	};

	const saveDisabled =
		!current || !!current.decodeError || !current.source || lastApply.width === 0 || lastApply.height === 0;

	const handleSave = async () => {
		if (saveDisabled || !current?.source || !schedulerRef.current) return;
		setSaving(true);
		try {
			const result = await schedulerRef.current.apply(current.source, current.ops);
			setLastApply({width: result.width, height: result.height});
			if (result.width === 0 || result.height === 0) return;
			const imageData = bufferToImageData(result);
			if (!imageData) return;
			const canvas = document.createElement("canvas");
			canvas.width = result.width;
			canvas.height = result.height;
			const ctx = canvas.getContext("2d");
			if (!ctx) return;
			ctx.putImageData(imageData, 0, 0);
			const blob = await new Promise<Blob | null>((resolve) =>
				canvas.toBlob(resolve, exportMime(current.ops.export.format), exportQuality(current.ops))
			);
			if (!blob) {
				message.error("导出失败");
				return;
			}
			const url = URL.createObjectURL(blob);
			startBrowserDownload(url, exportDownloadFileName(current.name, current.ops.export.format));
			URL.revokeObjectURL(url);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "处理失败");
		} finally {
			setSaving(false);
		}
	};

	const onDropFiles = (e: React.DragEvent) => {
		e.preventDefault();
		setDragOver(false);
		void importFiles(e.dataTransfer.files);
	};

	const ops = current?.ops;
	const trimModes = [
		{value: "transparent" as const, label: "透明"},
		{value: "nearWhite" as const, label: "近白"},
		{value: "corner" as const, label: "边角"}
	];

	return (
		<Flex className="image-tools-page" gap="middle">
			<Flex vertical className="image-tools-left">
				<div className="image-tools-group">
					<Typography.Text strong>文件</Typography.Text>
					<Flex vertical gap={8} style={{marginTop: 8}}>
						<input
							ref={fileInputRef}
							type="file"
							multiple
							accept={ACCEPT}
							hidden
							onChange={(e) => {
								if (e.target.files) void importFiles(e.target.files);
								e.target.value = "";
							}}
						/>
						<Button icon={<UploadOutlined />} onClick={() => fileInputRef.current?.click()}>
							导入图片
						</Button>
						{items.map((item) => (
							<div
								key={item.id}
								className={`image-tools-file${item.id === currentId ? " active" : ""}`}
								onClick={() => setCurrentIdState(setCurrentId(item.id, ids))}
							>
								<Typography.Text ellipsis type={item.decodeError ? "danger" : undefined}>
									{item.name}
								</Typography.Text>
							</div>
						))}
					</Flex>
				</div>

				<div className="image-tools-group">
					<Typography.Text strong>裁剪</Typography.Text>
					<Typography.Paragraph type="secondary" style={{margin: "8px 0"}}>
						裁剪在去除空白之后
					</Typography.Paragraph>
					<Flex vertical gap={8}>
						<Flex align="center" justify="space-between">
							<span>去除空白</span>
							<Switch
								checked={!!ops?.trim.enabled}
								disabled={!current || !!current.decodeError}
								onChange={(enabled) =>
									patchCurrentOps((o) => ({...o, trim: {...o.trim, enabled}}))
								}
							/>
						</Flex>
						<Select
							value={ops?.trim.mode}
							disabled={!ops?.trim.enabled}
							options={trimModes}
							onChange={(mode) => patchCurrentOps((o) => ({...o, trim: {...o.trim, mode}}))}
						/>
						{(ops?.trim.mode === "nearWhite" || ops?.trim.mode === "corner") && (
							<>
								<Typography.Text type="secondary">容差</Typography.Text>
								<Slider
									min={0}
									max={100}
									value={ops.trim.tolerance}
									disabled={!ops.trim.enabled}
									onChange={(tolerance) =>
										patchCurrentOps((o) => ({...o, trim: {...o.trim, tolerance}}))
									}
								/>
							</>
						)}
						<Checkbox
							checked={!!ops?.trim.sides.top}
							disabled={!ops?.trim.enabled}
							onChange={(e) =>
								patchCurrentOps((o) => ({...o, trim: {...o.trim, sides: {...o.trim.sides, top: e.target.checked}}}))
							}
						>
							上
						</Checkbox>
						<Checkbox
							checked={!!ops?.trim.sides.bottom}
							disabled={!ops?.trim.enabled}
							onChange={(e) =>
								patchCurrentOps((o) => ({
									...o,
									trim: {...o.trim, sides: {...o.trim.sides, bottom: e.target.checked}}
								}))
							}
						>
							下
						</Checkbox>
						<Checkbox
							checked={!!ops?.trim.sides.left}
							disabled={!ops?.trim.enabled}
							onChange={(e) =>
								patchCurrentOps((o) => ({
									...o,
									trim: {...o.trim, sides: {...o.trim.sides, left: e.target.checked}}
								}))
							}
						>
							左
						</Checkbox>
						<Checkbox
							checked={!!ops?.trim.sides.right}
							disabled={!ops?.trim.enabled}
							onChange={(e) =>
								patchCurrentOps((o) => ({
									...o,
									trim: {...o.trim, sides: {...o.trim.sides, right: e.target.checked}}
								}))
							}
						>
							右
						</Checkbox>
						<Button
							disabled={!current || !!current.decodeError}
							type={cropActive ? "primary" : "default"}
							onClick={() => setCropActive((v) => !v)}
						>
							框选裁剪
						</Button>
						<Button
							disabled={!ops?.crop}
							onClick={() => {
								setCropActive(false);
								patchCurrentOps((o) => ({...o, crop: null}));
							}}
						>
							清除裁剪
						</Button>
					</Flex>
				</div>

				<div className="image-tools-group">
					<Typography.Text strong>变换</Typography.Text>
					<Flex vertical gap={8} style={{marginTop: 8}}>
						<Button
							disabled={!current || !!current.decodeError}
							onClick={() =>
								patchCurrentOps((o) => ({
									...o,
									rotateQuarterTurns: ((o.rotateQuarterTurns + 1) % 4) as 0 | 1 | 2 | 3
								}))
							}
						>
							旋转 90°
						</Button>
						<Checkbox
							checked={!!ops?.flipH}
							disabled={!current || !!current.decodeError}
							onChange={(e) => patchCurrentOps((o) => ({...o, flipH: e.target.checked}))}
						>
							水平翻转
						</Checkbox>
						<Checkbox
							checked={!!ops?.flipV}
							disabled={!current || !!current.decodeError}
							onChange={(e) => patchCurrentOps((o) => ({...o, flipV: e.target.checked}))}
						>
							垂直翻转
						</Checkbox>
						<Select
							value={ops?.resize.mode ?? "none"}
							disabled={!current || !!current.decodeError}
							options={[
								{value: "none", label: "不缩放"},
								{value: "pixels", label: "像素"},
								{value: "percent", label: "百分比"}
							]}
							onChange={(mode) =>
								patchCurrentOps((o) => ({
									...o,
									resize:
										mode === "percent"
											? {mode, percent: o.resize.percent ?? 100}
											: mode === "pixels"
												? {mode, width: o.resize.width, height: o.resize.height}
												: {mode}
								}))
							}
						/>
						{ops?.resize.mode === "pixels" && (
							<Space>
								<InputNumber
									min={1}
									placeholder="宽"
									value={ops.resize.width}
									onChange={(width) =>
										patchCurrentOps((o) => ({
											...o,
											resize: {...o.resize, mode: "pixels", width: width ?? undefined}
										}))
									}
								/>
								<InputNumber
									min={1}
									placeholder="高"
									value={ops.resize.height}
									onChange={(height) =>
										patchCurrentOps((o) => ({
											...o,
											resize: {...o.resize, mode: "pixels", height: height ?? undefined}
										}))
									}
								/>
							</Space>
						)}
						{ops?.resize.mode === "percent" && (
							<InputNumber
								min={1}
								addonAfter="%"
								value={ops.resize.percent}
								onChange={(percent) =>
									patchCurrentOps((o) => ({
										...o,
										resize: {mode: "percent", percent: percent ?? 100}
									}))
								}
							/>
						)}
					</Flex>
				</div>

				<div className="image-tools-group">
					<Typography.Text strong>调色</Typography.Text>
					<Flex vertical gap={8} style={{marginTop: 8}}>
						<Typography.Text type="secondary">亮度</Typography.Text>
						<Slider
							min={-100}
							max={100}
							value={ops?.brightness ?? 0}
							disabled={!current || !!current.decodeError}
							onChange={(brightness) => patchCurrentOps((o) => ({...o, brightness}))}
						/>
						<Typography.Text type="secondary">对比度</Typography.Text>
						<Slider
							min={-100}
							max={100}
							value={ops?.contrast ?? 0}
							disabled={!current || !!current.decodeError}
							onChange={(contrast) => patchCurrentOps((o) => ({...o, contrast}))}
						/>
						<Checkbox
							checked={!!ops?.grayscale}
							disabled={!current || !!current.decodeError}
							onChange={(e) => patchCurrentOps((o) => ({...o, grayscale: e.target.checked}))}
						>
							灰度
						</Checkbox>
						<Checkbox
							checked={!!ops?.invert}
							disabled={!current || !!current.decodeError}
							onChange={(e) => patchCurrentOps((o) => ({...o, invert: e.target.checked}))}
						>
							反相
						</Checkbox>
					</Flex>
				</div>

				<div className="image-tools-group">
					<Typography.Text strong>导出</Typography.Text>
					<Flex vertical gap={8} style={{marginTop: 8}}>
						<Select
							value={ops?.export.format}
							disabled={!current || !!current.decodeError}
							options={[
								{value: "jpeg", label: "JPEG"},
								{value: "png", label: "PNG"},
								{value: "webp", label: "WebP"}
							]}
							onChange={(format) =>
								patchCurrentOps((o) => ({...o, export: {...o.export, format}}))
							}
						/>
						{ops?.export.format === "jpeg" && (
							<>
								<Typography.Text type="secondary">质量</Typography.Text>
								<Slider
									min={1}
									max={100}
									value={ops.export.jpegQuality}
									onChange={(jpegQuality) =>
										patchCurrentOps((o) => ({...o, export: {...o.export, jpegQuality}}))
									}
								/>
							</>
						)}
						{ops?.export.format === "webp" && (
							<>
								<Checkbox
									checked={ops.export.webpLossless}
									onChange={(e) =>
										patchCurrentOps((o) => ({
											...o,
											export: {...o.export, webpLossless: e.target.checked}
										}))
									}
								>
									无损
								</Checkbox>
								{!ops.export.webpLossless && (
									<>
										<Typography.Text type="secondary">质量</Typography.Text>
										<Slider
											min={1}
											max={100}
											value={ops.export.webpQuality}
											onChange={(webpQuality) =>
												patchCurrentOps((o) => ({...o, export: {...o.export, webpQuality}}))
											}
										/>
									</>
								)}
							</>
						)}
					</Flex>
				</div>

				<Button
					disabled={!current || !!current.decodeError}
					onClick={() => {
						if (!current) return;
						patchCurrentOps(() => createDefaultImageOps(current.kind));
						setCropActive(false);
					}}
				>
					重置当前图
				</Button>
			</Flex>

			<Flex vertical flex={1} className="image-tools-right">
				<div
					ref={editorRef}
					className="image-tools-editor flex-1"
					onDragOver={(e) => {
						e.preventDefault();
						setDragOver(true);
					}}
					onDragLeave={() => setDragOver(false)}
					onDrop={onDropFiles}
				>
					<canvas
						ref={canvasRef}
						className={`image-tools-canvas${cropActive ? " cropping" : ""}`}
						onPointerDown={onPointerDown}
						onPointerMove={onPointerMove}
						onPointerUp={onPointerUp}
						onPointerCancel={onPointerUp}
					/>
					{!current && (
						<Flex
							align="center"
							justify="center"
							className={`image-tools-empty${dragOver ? " drag" : ""}`}
						>
							<Typography.Text type="secondary">拖放图片到此处，或使用左侧导入</Typography.Text>
						</Flex>
					)}
					{current?.decodeError && (
						<Flex align="center" justify="center" className="image-tools-empty">
							<Typography.Text type="danger">{current.decodeError}</Typography.Text>
						</Flex>
					)}
					{preview && preview.width > 0 && (
						<Space className="image-tools-zoom">
							<Button size="small" icon={<ZoomOutOutlined />} onClick={() => zoomBy(1 / 1.1)} />
							<Button size="small" icon={<ZoomInOutlined />} onClick={() => zoomBy(1.1)} />
							<Button size="small" icon={<ExpandOutlined />} onClick={resetView} />
						</Space>
					)}
				</div>
				<Flex justify="flex-end" className="shrink-0" style={{marginTop: 12}}>
					<Button type="primary" disabled={saveDisabled} loading={saving} onClick={() => void handleSave()}>
						保存
					</Button>
				</Flex>
			</Flex>
		</Flex>
	);
}
