import {useState} from "react";
import {
	Tabs,
	Input,
	Button,
	Alert,
	Card,
	Space,
	Typography,
	Flex,
	Upload,
	message
} from "antd";
import type {UploadFile} from "antd/es/upload/interface";
import {ArrowLeftOutlined, DownloadOutlined, EyeOutlined, InboxOutlined} from "@ant-design/icons";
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

export default function IconfontPage() {
	const [fileList, setFileList] = useState<UploadFile[]>([]);
	const [fontName, setFontName] = useState("iconfont");
	const [prefix, setPrefix] = useState("icon");
	const [startUnicode, setStartUnicode] = useState("e600");
	const [cssPreview, setCssPreview] = useState("");
	const [codepoints, setCodepoints] = useState<Record<string, number>>({});
	const [error, setError] = useState("");
	const [warnings, setWarnings] = useState<string[]>([]);
	const [loading, setLoading] = useState(false);

	const getSvgFiles = (): File[] => {
		return fileList
			.map((f) => f.originFileObj ?? f)
			.filter((f): f is File => f instanceof File);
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
		<div className="page-container">
			<Flex vertical gap="large">
				<Link to="/" style={{color: "#1677ff", width: "fit-content"}}>
					<ArrowLeftOutlined/> 返回首页
				</Link>

				<Title level={3}>SVG → Iconfont</Title>
				<Paragraph type="secondary">
					上传单色 SVG 图标，本地生成 woff2 / woff / ttf / css / html 预览包。CLI: npm run iconfont
				</Paragraph>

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
								label: "码点映射",
								children: (
									<Input.TextArea
										value={JSON.stringify(codepoints, null, 2)}
										readOnly
										autoSize={{minRows: 8, maxRows: 16}}
										style={{fontFamily: "monospace"}}
									/>
								)
							}
						]}
					/>
				)}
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
