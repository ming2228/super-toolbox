import {useEffect, useMemo, useRef, useState} from "react";
import {Alert, App, Button, Flex, Segmented, Select, Typography} from "antd";
import {saveDownload} from "../../utils/saveDownload";
import {chartSeries} from "./table";
import {errorText} from "./ResultPanel";

type Series = ReturnType<typeof chartSeries>[number];
const color = (i: number) => "hsl(" + (212 + 137.51 * i) % 360 + " 72% 60%)";

function draw(canvas: HTMLCanvasElement, series: Series, type: string) {
	const {title, points, unit} = series;
	const pie = type === "饼图";
	const width = pie ? 760 : Math.max(700, 120 + 86 * points.length);
	const height = pie ? Math.max(410, 92 + 30 * points.length) : 410;
	canvas.width = width * 2;
	canvas.height = height * 2;
	const ctx = canvas.getContext("2d")!;
	ctx.scale(2, 2);
	ctx.fillStyle = "#161d29";
	ctx.fillRect(0, 0, width, height);
	ctx.fillStyle = "white";
	ctx.font = "bold 20px sans-serif";
	ctx.textAlign = "center";
	ctx.fillText(title, width / 2, 36, width - 60);
	ctx.font = "16px sans-serif";
	if (pie) {
		const sum = points.reduce((a, p) => a + p.value, 0);
		let angle = -Math.PI / 2;
		ctx.textAlign = "left";
		points.forEach(({value, raw, label}, i) => {
			const end = angle + 2 * Math.PI * value / sum;
			ctx.fillStyle = color(i);
			ctx.beginPath();
			ctx.moveTo(190, 220);
			ctx.arc(190, 220, 148, angle, end);
			ctx.fill();
			angle = end;
			ctx.fillRect(390, 70 + i * 30, 14, 14);
			ctx.fillStyle = "white";
			ctx.fillText(label + "  ·  " + raw, 416, 83 + i * 30, 318);
		});
		return;
	}
	const values = points.map(p => p.value);
	const min = Math.min(0, ...values);
	const max = Math.max(0, ...values) || (min ? 0 : 1);
	const y = (value: number) => 336 - (value - min) / (max - min) * 252;
	const step = (width - 120) / points.length;
	const x = (i: number) => 88 + step * (i + .5);
	ctx.textAlign = "right";
	for (let i = 0; i <= 4; i++) {
		const value = min + (max - min) * (i / 4);
		ctx.fillStyle = "#c2cddf";
		ctx.fillText(Number(value.toPrecision(4)) + unit, 76, y(value) + 5, 70);
		ctx.fillStyle = "#334053";
		ctx.fillRect(88, y(value), width - 120, 1);
	}
	ctx.fillStyle = "#788aa4";
	ctx.fillRect(88, y(0), width - 120, 1);
	const line = type === "折线图";
	if (line) {
		ctx.beginPath();
		ctx.strokeStyle = "#5db4ff";
		ctx.lineWidth = 3;
		points.forEach(({value}, i) => ctx.lineTo(x(i), y(value)));
		ctx.stroke();
	}
	ctx.textAlign = "center";
	points.forEach(({label, value, raw}, i) => {
		ctx.fillStyle = "#5db4ff";
		if (line) {
			ctx.beginPath();
			ctx.arc(x(i), y(value), 5, 0, 2 * Math.PI);
			ctx.fill();
		} else {
			const bar = Math.min(70, step * .55);
			ctx.fillRect(x(i) - bar / 2, y(value), bar, y(0) - y(value));
		}
		ctx.fillStyle = "white";
		ctx.fillText(raw, x(i), y(value) + (value < 0 ? 22 : -12), step - 8);
		ctx.fillStyle = "#c2cddf";
		ctx.fillText(label, x(i), 389, step - 8);
	});
}

export function ChartPreview({rows, name}: {rows:string[][]; name:string}) {
	const {message} = App.useApp();
	const canvas = useRef<HTMLCanvasElement>(null);
	const [type, setType] = useState("柱状图");
	const [layout, setLayout] = useState("按列");
	const [index, setIndex] = useState(0);
	const groups = useMemo(() => chartSeries(rows, layout === "按行"), [rows, layout]);
	const series = groups[index];
	const total = series?.points.reduce((sum, p) => sum + Math.abs(p.value), 0);
	const error = !series?.valid || !Number.isFinite(total) ? "请检查分类和数值，尝试切换行列或修正空值与单位。"
		: series.points.length > 80 ? "单个系列超过 80 个分类，请导出数据查看。"
		: type === "饼图" && (!total || series.points.some(p => p.value < 0)) ? "饼图需要非负数值，且合计大于零。" : "";
	useEffect(() => {
		if (!error && canvas.current) draw(canvas.current, series, type);
	}, [error, series, type]);
	return <>
		<Flex gap={8} align="center" wrap>
			<Segmented options={["柱状图", "折线图", "饼图"]} value={type} onChange={setType} />
			<Segmented options={["按列", "按行"]} value={layout} onChange={value => {setLayout(value); setIndex(0);}} />
			{groups.length > 1 && <Select aria-label="数据系列" style={{width:160}} value={index}
				options={groups.map((group, i) => ({label:group.title, value:i}))} onChange={setIndex} />}
			<Button disabled={!!error} onClick={() => canvas.current?.toBlob(blob => {
				if (!blob) return message.error("图表导出失败");
				void saveDownload(blob, name + ".png").catch(e => message.error(errorText(e)));
			})}>导出 PNG</Button>
		</Flex>
		{error ? <Alert type="warning" showIcon title={error} /> : <>
			<Typography.Text type="secondary">根据当前识别数据重绘，请对照原图核对数值。</Typography.Text>
			<div style={{overflow:"auto", maxHeight:"60vh"}}>
				<canvas ref={canvas} role="img" aria-label={series.title + type}
					style={{width:"100%", minWidth:type === "饼图" ? 380 : Math.max(380, series.points.length * 60)}} />
			</div>
		</>}
	</>;
}
