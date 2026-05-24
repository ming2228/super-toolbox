import {useEffect, useState} from "react";
import {
	Tabs,
	Input,
	InputNumber,
	Button,
	Alert,
	Card,
	Space,
	Typography,
	Flex,
	Upload,
	App,
	ColorPicker,
	Radio,
	Checkbox,
	Select
} from "antd";
import type {TextToSvgCanvasMode} from "../http/iconfont.ts";
import type {UploadFile} from "antd/es/upload/interface";
import {
	ArrowLeftOutlined,
	DownloadOutlined,
	EyeOutlined,
	InboxOutlined,
	FileTextOutlined
} from "@ant-design/icons";
import {Link} from "react-router-dom";
import axios from "axios";
import {iconfont} from "../http";

const {Text, Title, Paragraph} = Typography;
const {Dragger} = Upload;

function triggerDownload(blob: Blob, filename: string) {
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	a.click();
	URL.revokeObjectURL(url);
}

function triggerTextDownload(svg: string, filename: string) {
	triggerDownload(new Blob([svg], {type: "image/svg+xml"}), filename);
}

/** SVG 批量 → iconfont */
function IconfontBuildPanel() {
	const {message} = App.useApp();
	const [fileList, setFileList] = useState<UploadFile[]>([]);
	const [fontName, setFontName] = useState("iconfont");
	const [prefix, setPrefix] = useState("icon");
	const [startUnicode, setStartUnicode] = useState("e600");
	const [cssPreview, setCssPreview] = useState("");
	const [codepoints, setCodepoints] = useState<Record<string, string>>({});
	const [error, setError] = useState("");
	const [warnings, setWarnings] = useState<string[]>([]);
	const [loading, setLoading] = useState(false);

	const getSvgFiles = (): File[] => {
		const files: File[] = [];
		for (const item of fileList) {
			if (item.originFileObj instanceof File) files.push(item.originFileObj);
		}
		return files;
	};

	const handlePreview = async () => {
		const files = getSvgFiles();
		if (files.length === 0) {
			setError("请先上传 SVG 文件");
			return;
		}

		setLoading(true);
		setError("");
		setWarnings([]);
		try {
			const res = await iconfont.previewIconfont(files, {fontName, prefix, startUnicode});
			if (res.code === 200 && res.result) {
				setCssPreview(res.result.css);
				setCodepoints(res.result.codepoints);
				setWarnings(res.result.warnings ?? []);
				message.success(`已解析 ${Object.keys(res.result.codepoints).length} 个图标`);
			} else {
				setError(res.message || "预览失败");
				setCssPreview("");
				setCodepoints({});
				setWarnings([]);
			}
		} catch (e) {
			setError(getErrorMessage(e));
		} finally {
			setLoading(false);
		}
	};

	const handleDownload = async () => {
		const files = getSvgFiles();
		if (files.length === 0) {
			setError("请先上传 SVG 文件");
			return;
		}

		setLoading(true);
		setError("");
		try {
			const {blob, filename} = await iconfont.downloadIconfontZip(files, {
				fontName,
				prefix,
				startUnicode
			});
			triggerDownload(blob, filename);
			message.success("iconfont 包已下载");
		} catch (e) {
			setError(getErrorMessage(e));
		} finally {
			setLoading(false);
		}
	};

	return (
		<Flex vertical gap="large">
			<Card title="配置">
				<Space orientation="vertical" size="middle" style={{width: "100%"}}>
					<Flex gap="middle" wrap="wrap">
						<Flex vertical gap={4} style={{minWidth: 200}}>
							<Text>字体名称</Text>
							<Input value={fontName} onChange={(e) => setFontName(e.target.value)} placeholder="iconfont"/>
						</Flex>
						<Flex vertical gap={4} style={{minWidth: 200}}>
							<Text>CSS 类前缀</Text>
							<Input value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="icon"/>
						</Flex>
						<Flex vertical gap={4} style={{minWidth: 200}}>
							<Text>起始 Unicode (hex)</Text>
							<Input value={startUnicode} onChange={(e) => setStartUnicode(e.target.value)} placeholder="e600"/>
						</Flex>
					</Flex>
				</Space>
			</Card>

			<Card title="上传 SVG">
				<Dragger
					multiple
					accept=".svg"
					fileList={fileList}
					beforeUpload={() => false}
					onChange={({fileList: list}) => setFileList(list)}
					onRemove={(file) => {
						setFileList((prev) => prev.filter((f) => f.uid !== file.uid));
					}}
				>
					<p className="ant-upload-drag-icon">
						<InboxOutlined/>
					</p>
					<p className="ant-upload-text">点击或拖拽 SVG 文件到此处</p>
					<p className="ant-upload-hint">仅支持 .svg，建议单色 path + fill，无渐变与描边</p>
				</Dragger>
			</Card>

			{error && <Alert type="error" title={error} showIcon closable onClose={() => setError("")}/>}

			{warnings.length > 0 && (
				<Alert
					type="warning"
					title="部分格式未生成"
					description={warnings.join("；")}
					showIcon
					closable
					onClose={() => setWarnings([])}
				/>
			)}

			<Space>
				<Button icon={<EyeOutlined/>} loading={loading} onClick={handlePreview}>
					预览 CSS
				</Button>
				<Button type="primary" icon={<DownloadOutlined/>} loading={loading} onClick={handleDownload}>
					下载 ZIP 包
				</Button>
			</Space>

			{(cssPreview || Object.keys(codepoints).length > 0) && (
				<Tabs
					items={[
						{
							key: "css",
							label: "CSS",
							children: (
								<Input.TextArea
									value={cssPreview}
									readOnly
									autoSize={{minRows: 12, maxRows: 24}}
									style={{fontFamily: "monospace"}}
								/>
							)
						},
							{
								key: "codepoints",
								label: "码点映射 (hex)",
								children: (
									<Input.TextArea
										value={JSON.stringify(codepoints, null, 2)}
										readOnly
										autoSize={{minRows: 8, maxRows: 16}}
										style={{fontFamily: "monospace"}}
										placeholder={'{ "home": "e600", "search": "e601" }'}
									/>
								)
							}
					]}
				/>
			)}
		</Flex>
	);
}

/** 文字 → SVG path（opentype.js） */
function TextToSvgPanel() {
	const {message} = App.useApp();
	const [text, setText] = useState("煲珠公");
	const [fontSize, setFontSize] = useState(72);
	const [fill, setFill] = useState("#333333");
	const [canvasMode, setCanvasMode] = useState<TextToSvgCanvasMode>("auto");
	const [canvasWidth, setCanvasWidth] = useState(1024);
	const [canvasHeight, setCanvasHeight] = useState(64);
	const [fitInCanvas, setFitInCanvas] = useState(false);
	const [canvasPadding, setCanvasPadding] = useState(0);
	const [canvasSizeRound, setCanvasSizeRound] = useState<"exact" | "ceil">("ceil");
	const [lastPathSize, setLastPathSize] = useState<{w: number; h: number} | null>(null);
	const [fontSource, setFontSource] = useState<"bundled" | "upload">("bundled");
	const [bundledFonts, setBundledFonts] = useState<{id: string; name: string}[]>([]);
	const [selectedBundledFont, setSelectedBundledFont] = useState<string | undefined>();
	const [fontFile, setFontFile] = useState<UploadFile[]>([]);
	const [svgOutput, setSvgOutput] = useState("");
	const [error, setError] = useState("");
	const [loading, setLoading] = useState(false);

	useEffect(() => {
		iconfont.getBundledFonts().then((res) => {
			if (res.code === 200 && res.result) {
				const list = res.result.fonts ?? [];
				setBundledFonts(list);
				if (list.length > 0) {
					setFontSource("bundled");
					setSelectedBundledFont(
						res.result.defaultFontId ?? list[0].id
					);
				} else {
					setFontSource("upload");
				}
			}
		});
	}, []);

	const getFontFile = (): File | undefined => {
		const f = fontFile[0]?.originFileObj ?? fontFile[0];
		return f instanceof File ? f : undefined;
	};

	const handleConvert = async () => {
		if (!text.trim()) {
			setError("请输入要转换的文字");
			return;
		}
		const uploaded = getFontFile();
		if (fontSource === "upload" && !uploaded) {
			setError("请选择要上传的字体文件");
			return;
		}
		if (fontSource === "bundled" && !selectedBundledFont) {
			setError("请选择项目内置字体，或将字体放入 server/src/assets/fonts/");
			return;
		}

		setLoading(true);
		setError("");
		try {
			const res = await iconfont.convertTextToSvg({
				text: text.trim(),
				fontSize,
				fill,
				canvasMode,
				width: canvasMode === "fixed" ? canvasWidth : undefined,
				height:
					canvasMode === "fixed" || canvasMode === "fixed-height"
						? canvasHeight
						: undefined,
				fitInCanvas:
					canvasMode === "fixed" || canvasMode === "fixed-height"
						? fitInCanvas
						: undefined,
				padding:
					canvasMode === "fixed" || canvasMode === "fixed-height"
						? canvasPadding / 100
						: undefined,
				canvasSizeRound,
				bundledFont: fontSource === "bundled" ? selectedBundledFont : undefined,
				fontFile: fontSource === "upload" ? uploaded : undefined
			});
			if (res.code === 200 && res.result) {
				setSvgOutput(res.result.svg);
				setLastPathSize({
					w: res.result.pathWidth,
					h: res.result.pathHeight
				});
				const pw = res.result.pathWidth.toFixed(1);
				const ph = res.result.pathHeight.toFixed(1);
				message.success(
					`画布 ${res.result.width}×${res.result.height}，轮廓精确 ${pw}×${ph}`
				);
			} else {
				setError(res.message || "转换失败");
				setSvgOutput("");
			}
		} catch (e) {
			setError(getErrorMessage(e));
			setSvgOutput("");
		} finally {
			setLoading(false);
		}
	};

	const handleDownloadSvg = () => {
		if (!svgOutput) return;
		triggerTextDownload(svgOutput, "text-icon.svg");
		message.success("SVG 已下载");
	};

	return (
		<Flex vertical gap="large">
			<Card title="字体">
				<Space orientation="vertical" size="middle" style={{width: "100%"}}>
					<Radio.Group
						value={fontSource}
						onChange={(e) => setFontSource(e.target.value)}
						options={[
							{
								label: `项目字体 (${bundledFonts.length})`,
								value: "bundled",
								disabled: bundledFonts.length === 0
							},
							{label: "上传字体文件", value: "upload"}
						]}
					/>

					{fontSource === "bundled" && bundledFonts.length > 0 && (
						<Flex vertical gap={4}>
							<Text type="secondary">目录：server/src/assets/fonts；HTTP：/assets/fonts/</Text>
							<Select
								style={{width: "100%", maxWidth: 480}}
								placeholder="选择内置字体"
								value={selectedBundledFont}
								onChange={setSelectedBundledFont}
								options={bundledFonts.map((f) => ({
									label: f.name,
									value: f.id
								}))}
							/>
						</Flex>
					)}

					{fontSource === "bundled" && bundledFonts.length === 0 && (
						<Alert
							type="info"
							showIcon
							title="暂无内置字体"
							description="请将 .ttf/.otf 放入 server/src/assets/fonts/（见该目录 README），或通过 /static/fonts/ 引用；亦可上传字体文件"
						/>
					)}

					{fontSource === "upload" && (
						<Upload
							accept=".ttf,.otf,.woff,.woff2"
							maxCount={1}
							fileList={fontFile}
							beforeUpload={() => false}
							onChange={({fileList: list}) => setFontFile(list)}
							onRemove={() => setFontFile([])}
						>
							<Button>选择 TTF / OTF 字体</Button>
						</Upload>
					)}
				</Space>
			</Card>

			<Card title="文字与样式">
				<Space orientation="vertical" size="middle" style={{width: "100%"}}>
					<Flex vertical gap={4}>
						<Text>文字内容</Text>
						<Input.TextArea
							value={text}
							onChange={(e) => setText(e.target.value)}
							placeholder="输入中文或任意字符"
							autoSize={{minRows: 2, maxRows: 6}}
						/>
					</Flex>
					<Flex gap="middle" wrap="wrap">
						<Flex vertical gap={4}>
							<Text>字号</Text>
							<InputNumber min={12} max={512} value={fontSize} onChange={(v) => setFontSize(v ?? 72)}/>
						</Flex>
						<Flex vertical gap={4}>
							<Text>填充色</Text>
							<ColorPicker
								value={fill}
								onChange={(_, hex) => setFill(hex)}
								showText
							/>
						</Flex>
					</Flex>

					<Flex vertical gap={8}>
						<Text>画布尺寸</Text>
						<Radio.Group
							value={canvasMode}
							onChange={(e) => setCanvasMode(e.target.value)}
							options={[
								{label: "自动撑开（宽高贴合轮廓）", value: "auto"},
								{label: "固定高度，宽度自动", value: "fixed-height"},
								{label: "固定宽高", value: "fixed"}
							]}
						/>
					</Flex>

					<Checkbox
						checked={canvasSizeRound === "ceil"}
						onChange={(e) => setCanvasSizeRound(e.target.checked ? "ceil" : "exact")}
					>
						画布尺寸向上取整（否则与 path 包围盒一致，如高 15.3 则 SVG 高 15.3）
					</Checkbox>

					{(canvasMode === "fixed" || canvasMode === "fixed-height") && (
						<Flex vertical gap="middle">
							<Flex gap="middle" wrap="wrap">
								{canvasMode === "fixed" && (
									<Flex vertical gap={4}>
										<Text>画布宽</Text>
										<InputNumber
											min={1}
											max={4096}
											value={canvasWidth}
											onChange={(v) => setCanvasWidth(v ?? 1024)}
											addonAfter="px"
										/>
									</Flex>
								)}
								<Flex vertical gap={4}>
									<Text>画布高</Text>
									<InputNumber
										min={1}
										max={4096}
										value={canvasHeight}
										onChange={(v) => setCanvasHeight(v ?? 64)}
										addonAfter="px"
									/>
								</Flex>
								<Flex vertical gap={4}>
									<Text>内边距</Text>
									<InputNumber
										min={0}
										max={45}
										value={canvasPadding}
										onChange={(v) => setCanvasPadding(v ?? 0)}
										addonAfter="%"
									/>
								</Flex>
							</Flex>
							{canvasMode === "fixed" && (
								<Checkbox
									checked={fitInCanvas}
									onChange={(e) => setFitInCanvas(e.target.checked)}
								>
									缩放轮廓以适应画布（左上对齐 0,0；不勾选则保持原始大小，可能超出画布）
								</Checkbox>
							)}
							{canvasMode === "fixed-height" && (
								<Checkbox
									checked={fitInCanvas}
									onChange={(e) => setFitInCanvas(e.target.checked)}
								>
									撑满画布高度（不勾选则保持字号，在画布内垂直居中；宽自动）
								</Checkbox>
							)}
						</Flex>
					)}

					{lastPathSize && (
						<Text type="secondary">
							上次轮廓精确尺寸 {lastPathSize.w.toFixed(1)} × {lastPathSize.h.toFixed(1)} px（path 左上为 0,0）
						</Text>
					)}
				</Space>
			</Card>

			{error && <Alert type="error" title={error} showIcon closable onClose={() => setError("")}/>}

			<Space>
				<Button type="primary" icon={<FileTextOutlined/>} loading={loading} onClick={handleConvert}>
					生成 SVG Path
				</Button>
				<Button icon={<DownloadOutlined/>} disabled={!svgOutput} onClick={handleDownloadSvg}>
					下载 SVG
				</Button>
			</Space>

			{svgOutput && (
				<Tabs
					items={[
						{
							key: "preview",
							label: "图形预览",
							children: (
								<Card
									style={{
										background: "#1f1f1f",
										textAlign: "center",
										padding: 24
									}}
								>
									<div
										style={{maxWidth: 320, margin: "0 auto"}}
										dangerouslySetInnerHTML={{__html: svgOutput}}
									/>
								</Card>
							)
						},
						{
							key: "code",
							label: "SVG 源码",
							children: (
								<Input.TextArea
									value={svgOutput}
									readOnly
									autoSize={{minRows: 12, maxRows: 24}}
									style={{fontFamily: "monospace"}}
								/>
							)
						}
					]}
				/>
			)}
		</Flex>
	);
}

export default function IconfontPage() {
	const [activeTab, setActiveTab] = useState("iconfont");

	return (
		<div className="page-container">
			<Flex vertical gap="large">
				<Link to="/" style={{color: "#1677ff", width: "fit-content"}}>
					<ArrowLeftOutlined/> 返回首页
				</Link>

				<Title level={3}>SVG / Iconfont 工具</Title>
				<Paragraph type="secondary">
					批量 SVG 转 iconfont，或将中文文字转为 path 版 SVG 后再参与打包。
				</Paragraph>

				<Tabs
					activeKey={activeTab}
					onChange={setActiveTab}
					items={[
						{
							key: "iconfont",
							label: "SVG → Iconfont",
							children: <IconfontBuildPanel/>
						},
						{
							key: "text-to-svg",
							label: "文字 → SVG Path",
							children: <TextToSvgPanel/>
						}
					]}
				/>
			</Flex>
		</div>
	);
}

function getErrorMessage(e: unknown): string {
	if (axios.isAxiosError(e)) {
		const data = e.response?.data as AppClient.Result<null> | undefined;
		if (data?.message) return data.message;
		if (e.message) return e.message;
	}
	return e instanceof Error ? e.message : "请求失败";
}
