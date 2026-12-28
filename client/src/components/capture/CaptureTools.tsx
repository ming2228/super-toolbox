import {
	ArrowUpOutlined, BgColorsOutlined, BlockOutlined, BorderOutlined, CheckOutlined, CloseOutlined, CopyOutlined, DeleteOutlined,
	DownloadOutlined, DragOutlined, EditOutlined, FontSizeOutlined, FullscreenOutlined, HighlightOutlined, PushpinOutlined, RedoOutlined, ScanOutlined, UndoOutlined
} from "@ant-design/icons";
import type { Style, Tool } from "./annotations";

const tools = [
	["move","选择或移动",DragOutlined], ["box","方框",BorderOutlined],
	["ellipse","圆圈",() => <i className="shot-circle" />], ["arrow","箭头",ArrowUpOutlined],
	["text","文字",FontSizeOutlined], ["pen","涂鸦",EditOutlined],
	["mosaic","马赛克画笔",HighlightOutlined], ["mask","矩形马赛克",BlockOutlined]
] as const;

type Props = {
	tool: Tool;
	choose: (tool: Tool) => void;
	options: Style;
	update: (style: Style) => void;
	setting: Tool;
	remove?: () => void;
	undo?: () => void;
	redo?: () => void;
	watermark: () => void;
	ocr: () => void;
	ai?: () => void;
	active: boolean;
	finish: (action: "pin" | "save" | "copy") => void;
	cancel: () => void;
	busy: boolean;
	editingPin: boolean;
	fit?: () => void;
};

export function CaptureTools(props: Props) {
	const {tool, options, setting, update} = props;
	const mosaic = setting === "mask" || setting === "mosaic";
	function slider(label:string, key:Exclude<keyof Style,"color" | "bold">, min:number, max:number) {
		return <label>{label}
			<input type="range" min={min} max={max} value={options[key]}
				onChange={e => update({...options,[key]:e.target.valueAsNumber})} />
			<output>{options[key]}{key === "strength" ? "%" : ""}</output>
		</label>;
	}
	return <>
		<div className="shot-bar">
			{tools.map(([id,title,Icon]) => <button key={id} title={title} aria-label={title}
				aria-pressed={tool === id} onClick={() => props.choose(id)}><Icon /></button>)}
			<button aria-pressed={props.active} onClick={props.watermark} title="水印"><BgColorsOutlined />水印</button>
			<span className="shot-sep" />
			<button disabled={!props.undo} title="撤销" onClick={props.undo}><UndoOutlined /></button>
			<button disabled={!props.redo} title="重做" onClick={props.redo}><RedoOutlined /></button>
			<button disabled={!props.remove} aria-label="删除标注" title={props.remove ? "删除标注" : "先用「选择或移动」选中标注"} onClick={props.remove}><DeleteOutlined /></button>
			<span className="shot-sep" />
			<button disabled={props.busy} title="提取文字" aria-label="提取文字" onClick={props.ocr}><ScanOutlined /></button>
			{props.ai && <button disabled={props.busy} title="发送到 AI 识别" aria-label="发送到 AI 识别" onClick={props.ai}>AI</button>}
			{props.fit && <button disabled={props.busy} title="全部预览" aria-label="全部预览" onClick={props.fit}><FullscreenOutlined /></button>}
			{!props.editingPin && <button disabled={props.busy} title="钉图" onClick={() => props.finish("pin")}><PushpinOutlined /></button>}
			<button disabled={props.busy} title="另存为" onClick={() => props.finish("save")}><DownloadOutlined /></button>
			<button disabled={props.busy} title={props.editingPin ? "取消编辑 (Esc)" : "取消截图 (Esc)"} onClick={props.cancel}><CloseOutlined /></button>
			{props.editingPin ?
				<button disabled={props.busy} className="shot-primary" title="完成 (Enter)" onClick={() => props.finish("pin")}><CheckOutlined />完成</button> :
				<button disabled={props.busy} className="shot-primary" title="复制 (Enter)" onClick={() => props.finish("copy")}><CopyOutlined />复制</button>}
		</div>
		{setting !== "move" && <div className="shot-bar shot-options">
			{!mosaic && <>
				{["#ff4438","#ffb300","#23b26d","#226fff","#853ef9","#ffffff","#101828"].map(color =>
					<button className="shot-color" key={color} style={{backgroundColor:color}} title={color}
						aria-pressed={options.color === color} onClick={() => update({...options,color})} />)}
				<input title="自定义颜色" type="color" value={options.color} onChange={e => update({...options,color:e.target.value})} />
			</>}
			{setting === "text" && <button title="加粗" aria-pressed={options.bold} onClick={() => update({...options,bold:!options.bold})}><b>B</b></button>}
			{setting === "text" ? slider("字号","size",10,128) : setting !== "mask" && slider("粗细","stroke",1,32)}
			{mosaic && <>{slider("大小","block",3,64)}{slider("强度","strength",10,100)}</>}
		</div>}
	</>;
}
