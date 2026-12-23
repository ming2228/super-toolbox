import {useCallback, useEffect, useRef, useState} from "react";
import {Button, Checkbox, Flex, InputNumber, Select, Slider, Typography, message} from "antd";
import {DownloadOutlined, UploadOutlined} from "@ant-design/icons";
import {useKeepAliveActive} from "../../layout/keepAliveActive.ts";
import {validCanvasSize} from "../../utils/imageToolsDocument.ts";
import {saveDownload} from "../../utils/saveDownload.ts";
import {channels, defaultLevels, enhancePixels, type Levels} from "./enhance.ts";
import {defaultWatermark, drawWatermark, WatermarkSettings} from "./index.ts";

type Mode = "single" | "batch" | "watermark" | "analyze";
type Source = {bitmap: ImageBitmap; name: string};

function LevelControls({levels, update}: {levels: Levels; update: (next: Levels) => void}) {
	const {channel, black, white, invert} = levels;
	return <Flex vertical gap={12}>
		<Typography.Text strong>增强通道</Typography.Text>
		<Select aria-label="增强通道" value={channel}
			options={Object.entries(channels).map(([value, label]) => ({value, label}))}
			onChange={value => update(value === "difference" ? defaultLevels : {channel: value, black: 0, white: 255, invert: false})}/>
		<Flex gap={12}>
			<label>黑场<InputNumber aria-label="黑场" style={{width: "100%"}} value={black} precision={0} min={0} max={white - 1}
				onChange={v => v !== null && v < white && update({...levels, black: v})}/></label>
			<label>白场<InputNumber aria-label="白场" style={{width: "100%"}} value={white} precision={0} min={black + 1} max={255}
				onChange={v => v !== null && v > black && update({...levels, white: v})}/></label>
		</Flex>
		<Slider range min={0} max={255} value={[black, white]} onChange={([low, high]) =>
			low < high && update({...levels, black: low, white: high})}/>
		<Flex gap={6} wrap>
			<Button size="small" onClick={() => update({channel: "gray", black: 240, white: 255, invert: false})}>浅色背景</Button>
			<Button size="small" onClick={() => update({channel: "gray", black: 0, white: 15, invert: false})}>深色背景</Button>
			<Button size="small" onClick={() => update(defaultLevels)}>紫绿差值</Button>
		</Flex>
		<Flex align="center" justify="space-between">
			<Checkbox checked={invert} onChange={event => update({...levels, invert: event.target.checked})}>反相</Checkbox>
			<Button size="small" onClick={() => update(defaultLevels)}>恢复默认</Button>
		</Flex>
		<Typography.Text type="secondary">
			本工具的隐形水印优先选紫绿差值。拖近黑场和白场可放大细微差异。增强只辅助肉眼辨认，无法判断水印是否存在。
		</Typography.Text>
	</Flex>;
}

export default function ImageWatermarkPanel({mode}: {mode: Mode}) {
	const active = useKeepAliveActive() && (mode === "watermark" || mode === "analyze");
	const analyze = mode === "analyze";
	const [source, setSource] = useState<Source>();
	const [options, setOptions] = useState(defaultWatermark);
	const [levels, setLevels] = useState(defaultLevels);
	const [withMark, setWithMark] = useState(false);
	const [compare, setCompare] = useState(false);
	const [actual, setActual] = useState(false);
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const original = useRef<HTMLCanvasElement>(null);
	const result = useRef<HTMLCanvasElement>(null);
	const revision = useRef(0);
	const hasMark = (options.mode === "visible" || options.mode === "both") && !!options.visible.text.trim() ||
		(options.mode === "hidden" || options.mode === "both") && !!options.hidden.text.trim();

	const load = useCallback(async (file: File) => {
		const id = ++revision.current;
		try {
			const bitmap = await createImageBitmap(file);
			if (id !== revision.current) {bitmap.close(); return;}
			if (!validCanvasSize(bitmap.width, bitmap.height)) {
				bitmap.close();
				message.error("图片单边最多 16384 像素，总像素最多 3200 万");
				return;
			}
			setSource({bitmap, name: file.name.replace(/\.[^.]+$/, "") || "图片"});
			setWithMark(false);
			setActual(false);
		} catch {
			if (id === revision.current) message.error("无法读取图片，请尝试 PNG 或 JPEG 文件");
		}
	}, []);

	useEffect(() => () => {revision.current++;}, []);
	useEffect(() => () => source?.bitmap.close(), [source]);
	useEffect(() => {
		if (!active) return;
		const paste = (event: ClipboardEvent) => {
			const file = Array.from(event.clipboardData?.files ?? []).find(f => f.type.startsWith("image/"));
			if (file) {event.preventDefault(); void load(file);}
		};
		window.addEventListener("paste", paste);
		return () => window.removeEventListener("paste", paste);
	}, [active, load]);

	useEffect(() => {
		if (!active || !source || !result.current) return;
		try {
			const {width, height} = source.bitmap;
			const ctx = result.current.getContext("2d", {willReadFrequently: true});
			if (!ctx) throw new Error();
			ctx.clearRect(0, 0, width, height);
			ctx.drawImage(source.bitmap, 0, 0);
			if (!analyze || withMark) drawWatermark(ctx, options);
			if (analyze) {
				const image = ctx.getImageData(0, 0, width, height);
				enhancePixels(image.data, levels);
				ctx.putImageData(image, 0, 0);
			}
			setFailed(false);
		} catch {
			setFailed(true);
			message.error("处理失败，请尝试更小的图片");
		}
	}, [active, source, analyze, options, withMark, levels]);

	useEffect(() => {
		const ctx = original.current?.getContext("2d");
		if (!source || !compare || !ctx) return;
		ctx.clearRect(0, 0, source.bitmap.width, source.bitmap.height);
		ctx.drawImage(source.bitmap, 0, 0);
	}, [source, compare]);

	const save = async () => {
		const canvas = result.current;
		if (!source || !canvas || saving) return;
		setSaving(true);
		try {
			const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
			if (!blob) throw new Error();
			const status = await saveDownload(blob, source.name + (analyze ? "-解析.png" : "-水印.png"));
			if (status === "browser") message.success("已发起 PNG 下载");
		} catch {
			message.error("导出失败，请重试");
		} finally {
			setSaving(false);
		}
	};

	const size = {width: source?.bitmap.width, height: source?.bitmap.height};
	const style = actual ? {} : {maxWidth: "100%", maxHeight: "100%"};
	return <Flex gap={12} style={{width: "100%", minHeight: 0}}
		onDragOver={e => e.preventDefault()} onDrop={e => {
			e.preventDefault();
			const file = e.dataTransfer.files[0];
			if (file) void load(file);
		}}>
		<Flex vertical gap={14} className="image-batch-form" style={{width: "min(310px, 48%)", padding: 16, overflow: "auto"}}>
			<input type="file" accept="image/*" hidden ref={input} onChange={e => {
				const file = e.target.files?.[0];
				if (file) void load(file);
				e.target.value = "";
			}}/>
			<Button icon={<UploadOutlined/>} onClick={() => input.current?.click()}>{source ? "更换图片" : "选择图片"}</Button>
			{analyze ? <>
				{hasMark && <Checkbox checked={withMark} onChange={e => setWithMark(e.target.checked)}>解析“添加水印”预览图</Checkbox>}
				<LevelControls levels={levels} update={setLevels}/>
			</> : <WatermarkSettings value={options} onChange={setOptions}/>}
			<Button type="primary" icon={<DownloadOutlined/>} loading={saving} disabled={!source || failed || (!analyze && !hasMark)}
				onClick={save}>{analyze ? "导出增强图" : "导出水印图"} PNG</Button>
		</Flex>
		<Flex vertical flex={1} gap={12} style={{minWidth: 0}}>
			{source && <Flex align="center" gap={12} wrap>
				<Typography.Text type="secondary">{size.width} × {size.height}</Typography.Text>
				<Checkbox checked={compare} onChange={e => setCompare(e.target.checked)}>原图对照</Checkbox>
				<Checkbox checked={actual} onChange={e => setActual(e.target.checked)}>实际大小</Checkbox>
				<Button size="small" onClick={() => {revision.current++; setSource(undefined);}}>清空图片</Button>
			</Flex>}
			<Flex className="image-batch-drop" flex={1} style={{flexDirection: "row", minHeight: 0, padding: 12}}>
				{source ? <>
					{compare && <Flex vertical flex={1} gap={6} style={{height: "100%", minWidth: 0}}>
						<Typography.Text>原图</Typography.Text>
						<div style={{flex: 1, overflow: "auto"}}><canvas ref={original} {...size} style={style}/></div>
					</Flex>}
					<Flex vertical flex={1} gap={6} style={{height: "100%", minWidth: 0}}>
						<Typography.Text>{analyze ? "增强图" : "水印预览"}</Typography.Text>
						<div style={{flex: 1, overflow: "auto"}}><canvas ref={result} {...size} style={style}/></div>
					</Flex>
				</> : <Typography.Text type="secondary">拖入图片，或在此页面粘贴剪贴板中的图片</Typography.Text>}
			</Flex>
		</Flex>
	</Flex>;
}
