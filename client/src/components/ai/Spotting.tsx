import {useEffect, useMemo, useRef, useState} from "react";
import {Alert, App, Button, Flex, Input, Segmented, Typography} from "antd";
import {MinusOutlined, PlusOutlined} from "@ant-design/icons";
import {canUseLocalExports} from "../../http/apiBase.ts";
import {copyToClipboard} from "../../utils/utils.ts";
import {saveDownload} from "../../utils/saveDownload.ts";
import {useJsonExportImport} from "../../utils/useJsonExportImport.ts";
import {errorText} from "./ResultPanel";
import {parseSpots, type Spot} from "./spotting.ts";
import "./spotting.css";

type Props = {image: string; text: string; selected: number; select: (i: number) => void};

// Scroll only the pane, keeping the rest of the workspace in place.
function reveal(pane: HTMLElement | null, target: Element | null | undefined) {
	if (!pane || !target) return;
	const box = pane.getBoundingClientRect(), item = target.getBoundingClientRect();
	if (item.top < box.top || item.bottom > box.bottom)
		pane.scrollTop += item.top - box.top - Math.max(0, (pane.clientHeight - item.height) / 2);
	if (item.left < box.left || item.right > box.right)
		pane.scrollLeft += item.left - box.left - Math.max(0, (pane.clientWidth - item.width) / 2);
}

export function SpotImage({image, text, selected, select}: Props) {
	const [zoom, setZoom] = useState(100);
	const [visible, setVisible] = useState(true);
	const pane = useRef<HTMLDivElement>(null);
	const pan = useRef<{x: number; y: number; left: number; top: number} | null>(null);
	const spots = useMemo(() => parseSpots(text), [text]);
	useEffect(() => {
		reveal(pane.current, pane.current?.querySelector("polygon.active"));
	}, [selected, zoom, visible, image]);
	return <div className="ai-stack">
		<Flex gap={6} align="center" wrap>
			<Button icon={<MinusOutlined />} aria-label="缩小" disabled={zoom <= 50} onClick={() => setZoom(zoom - 25)} />
			<Button title="重置缩放" onClick={() => setZoom(100)}>{zoom}%</Button>
			<Button icon={<PlusOutlined />} aria-label="放大" disabled={zoom >= 400} onClick={() => setZoom(zoom + 25)} />
			{!!spots.length && <Button onClick={() => setVisible(!visible)}>{visible ? "隐藏标注" : "显示标注"}</Button>}
			{visible && spots[selected] && <Typography.Text type="secondary">区域 {selected + 1} / {spots.length}</Typography.Text>}
		</Flex>
		<div ref={pane} className="ai-spot-canvas"
			onPointerDown={e => {
				if (!e.isPrimary || e.button !== 0) return;
				pan.current = {x: e.clientX, y: e.clientY, left: e.currentTarget.scrollLeft, top: e.currentTarget.scrollTop};
			}}
			onPointerMove={e => {
				const start = pan.current;
				if (!start || !e.isPrimary || !e.buttons) return;
				const dx = e.clientX - start.x, dy = e.clientY - start.y;
				if (Math.abs(dx) + Math.abs(dy) < 4) return;
				e.currentTarget.setPointerCapture(e.pointerId);
				e.currentTarget.scrollTo(start.left - dx, start.top - dy);
			}}
			onPointerUp={() => { pan.current = null; }}
			onPointerCancel={() => { pan.current = null; }}>
			<div className="ai-spot-surface" style={{width: zoom + "%"}}>
				<img src={image} alt="文字定位预览" draggable={false} />
				{visible && <svg viewBox="0 0 1000 1000" preserveAspectRatio="none">
					{spots.map(({points, label}, i) => <polygon key={i} points={points.join(" ")}
						className={selected === i ? "active" : undefined} onClick={() => select(i)}>
						<title>{i + 1} · {label}</title>
					</polygon>)}
				</svg>}
			</div>
		</div>
	</div>;
}

async function annotated(image: string, spots: Spot[]) {
	const img = new Image();
	img.src = image;
	await img.decode();
	const canvas = document.createElement("canvas");
	const w = canvas.width = img.naturalWidth, h = canvas.height = img.naturalHeight;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("无法绘制标注");
	ctx.drawImage(img, 0, 0);
	ctx.lineWidth = Math.max(1, Math.min(w, h) / 600);
	ctx.strokeStyle = "#1677ff";
	ctx.fillStyle = "rgba(22,119,255,.10)";
	for (const {points} of spots) {
		ctx.beginPath();
		points.forEach(([x, y]) => ctx.lineTo(x * w / 1000, y * h / 1000));
		ctx.closePath();
		ctx.fill();
		ctx.stroke();
	}
	return new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error("图片导出失败")), "image/png"));
}

export function SpotResult({image, text, selected, select, name, translate}: Props & {name: string; translate: (s: string) => void}) {
	const {message} = App.useApp();
	const openEditor = useJsonExportImport();
	const [tab, setTab] = useState("文字列表");
	const [busy, setBusy] = useState(false);
	const list = useRef<HTMLDivElement>(null);
	const spots = useMemo(() => parseSpots(text), [text]);
	const plain = spots.length ? spots.map(s => s.label).join("\n") : text;
	const partial = spots.length > 0 && spots.length < text.split("\n").filter(line => line.trim()).length;
	const json = useMemo(() => JSON.stringify({
		coordinateSystem: {origin: "top-left", width: 1000, height: 1000},
		regions: spots.map(({label, points}, i) => ({id: i + 1, text: label, points})),
	}, null, 2), [spots]);
	const current = spots.length ? tab : "原始结果";
	const value = current === "原始结果" ? text : current === "JSON" ? json : plain;
	useEffect(() => {
		if (selected >= 0) setTab("文字列表");
	}, [selected]);
	useEffect(() => {
		reveal(list.current, list.current?.children[selected]);
	}, [selected, current]);

	async function save(type: "txt" | "png" | "json" | "editor") {
		setBusy(true);
		try {
			const blob = type === "png" ? await annotated(image, spots) : type === "txt"
				? new Blob([current === "原始结果" ? text : plain], {type: "text/plain;charset=utf-8"})
				: new Blob([json], {type: "application/json"});
			if (type === "editor") await openEditor(blob, name + ".json");
			else await saveDownload(blob, name + "." + type);
		} catch (e) {
			message.error(errorText(e));
		} finally {
			setBusy(false);
		}
	}
	return <>
		{spots.length ? <Flex gap={8} align="center" wrap>
			<Segmented value={current} options={["文字列表", "JSON", "原始结果"]} onChange={next => {
				select(-1);
				setTab(next);
			}} />
			<Typography.Text type="secondary">{spots.length} 个区域</Typography.Text>
		</Flex> : <Alert type="warning" showIcon title="未解析出有效定位坐标，已显示原始结果。" />}
		{partial && <Alert type="warning" showIcon title="部分行缺少有效坐标，已从标注和结构化导出中跳过，请核对原始结果。" />}
		<Flex gap={6} wrap>
			<Button onClick={() => translate(plain)}>转到翻译</Button>
			<Button onClick={() => void copyToClipboard(value).then(() => message.success("已复制")).catch(e => message.error(errorText(e)))}>复制</Button>
			<Button disabled={busy} onClick={() => save("txt")}>导出 TXT</Button>
			{!!spots.length && <>
				<Button disabled={busy} onClick={() => save("json")}>导出 JSON</Button>
				<Button disabled={busy || !image} onClick={() => save("png")}>导出标注 PNG</Button>
				{canUseLocalExports() && <Button disabled={busy} onClick={() => save("editor")}>导入 JSON 编辑器</Button>}
			</>}
		</Flex>
		{current === "文字列表" ? <div ref={list} className="ai-spot-list">
			{spots.map(({label}, i) => <button key={i} type="button" aria-pressed={selected === i}
				onMouseEnter={() => select(i)} onFocus={() => select(i)} onClick={() => select(i)}>
				<span>{i + 1}</span>{label}
			</button>)}
		</div> : <Input.TextArea readOnly rows={14} aria-label={current} value={value} />}
	</>;
}
