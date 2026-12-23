import {useState} from "react";
import {Button, Checkbox, Flex, Input, InputNumber, Segmented, Select, Typography} from "antd";
import type {WatermarkLayer, WatermarkOptions} from "./watermark.ts";

const positions = ["左上", "上中", "右上", "左中", "居中", "右中", "左下", "下中", "右下"];
const grid = {display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: 8};

type Props = {value: WatermarkOptions; onChange: (next: WatermarkOptions) => void};

export function WatermarkSettings({value, onChange}: Props) {
	const [tab, setTab] = useState<"visible" | "hidden">("visible");
	const key = value.mode === "both" ? tab : value.mode === "hidden" ? "hidden" : "visible";
	const hidden = key === "hidden";
	const layer = value[key];
	const update = (patch: Partial<WatermarkLayer>) => onChange({...value, [key]: {...layer, ...patch}});
	const number = (field: "angle" | "fontSize" | "opacity" | "margin" | "gapX" | "gapY", label: string, min: number, max: number, step = 1) =>
		<label>{label}
			<InputNumber size="small" aria-label={label} style={{width: "100%"}} min={min} max={max} step={step}
				precision={step < 1 ? 1 : 0} value={layer[field]} onChange={v => v != null && update({[field]: v})}/>
		</label>;

	return <Flex vertical gap={10} style={{minWidth: 0}}>
		<Segmented<WatermarkOptions["mode"]> size="small" block aria-label="水印模式" options={[
			{value: "off", label: "关闭"}, {value: "visible", label: "明水印"},
			{value: "hidden", label: "隐形"}, {value: "both", label: "双重"}
		]} value={value.mode} onChange={mode => onChange({...value, mode})}/>
		{value.mode === "both" && <Segmented size="small" aria-label="编辑水印层" block value={tab}
			options={[{value: "visible", label: "明水印"}, {value: "hidden", label: "隐形水印"}]} onChange={setTab}/>}
		{value.mode !== "off" && <>
			<Input aria-label={hidden ? "隐形水印文字" : "明水印文字"} maxLength={120} allowClear value={layer.text}
				placeholder={hidden ? "输入隐形水印文字" : "输入明水印文字"} onChange={event => update({text: event.target.value})}/>
			<Segmented<WatermarkLayer["layout"]> size="small" block aria-label="水印排列" value={layer.layout}
				onChange={layout => update({layout})} options={[{value: "tile", label: "平铺"}, {value: "stagger", label: "交错"}, {value: "single", label: "单个"}]}/>
			{layer.layout === "single" && <div style={{...grid, gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: 4}}>
				{positions.map((label, position) => <Button key={label} size="small" type={position === layer.position ? "primary" : "default"}
					aria-pressed={position === layer.position} onClick={() => update({position})}>{label}</Button>)}
			</div>}
			<div style={grid}>
				{number("fontSize", "字号 (px)", 6, 512)}
				{number("angle", "角度 (°)", -180, 180)}
				{hidden ? number("opacity", "不透明度 (%)", 0.4, 5, 0.1) : number("opacity", "不透明度 (%)", 1, 100)}
				{hidden ? <label>色差方向
					<Select size="small" aria-label="色差方向" style={{width: "100%"}} value={layer.color} onChange={color => update({color})}
						options={[{value: "#ff00ff", label: "偏紫"}, {value: "#00ff00", label: "偏绿"}]}/>
				</label> : <label>文字颜色
					<input aria-label="文字颜色" type="color" style={{display: "block", width: "100%", height: 24}} value={layer.color}
						onChange={event => update({color: event.target.value})}/>
				</label>}
				{layer.layout === "single" ? number("margin", "边距 (px)", 0, 4096) : <>
					{number("gapX", "横向间距 (px)", 0, 4096)}
					{number("gapY", "纵向间距 (px)", 0, 4096)}
				</>}
				<Checkbox checked={layer.bold} onChange={event => update({bold: event.target.checked})}>加粗</Checkbox>
			</div>
			{(value.mode !== "visible" && !value.hidden.text.trim() || value.mode !== "hidden" && !value.visible.text.trim()) &&
				<Typography.Text type="warning">文字为空的水印层不会绘制。</Typography.Text>}
			{value.mode !== "visible" && <Typography.Text type="secondary" style={{fontSize: 12}}>
				隐形水印利用微小色差，可能肉眼可见。请用 PNG 保存，压缩或缩放可能使水印丢失。
			</Typography.Text>}
		</>}
	</Flex>;
}
