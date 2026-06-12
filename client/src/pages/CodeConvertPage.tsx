import {useCallback, useState} from "react";
import {Link} from "react-router-dom";
import {
	Alert,
	Button,
	Flex,
	Input,
	Menu,
	Typography,
	Upload,
	message
} from "antd";
import type {MenuProps} from "antd";
import {
	ArrowLeftOutlined,
	ClearOutlined,
	CopyOutlined,
	DownloadOutlined,
	SwapOutlined
} from "@ant-design/icons";
import codeConvert from "../http/codeConvert.ts";

const {TextArea} = Input;

type ConvertKind = "javaToDts";

const CONVERT_MENU: {key: ConvertKind; label: string}[] = [
	{key: "javaToDts", label: "Java → .d.ts"}
];

export default function CodeConvertPage() {
	const [kind, setKind] = useState<ConvertKind>("javaToDts");
	const [input, setInput] = useState("");
	const [sources, setSources] = useState<{name: string; content: string}[]>([]);
	const [output, setOutput] = useState("");
	const [errors, setErrors] = useState<{name?: string; message: string}[]>([]);
	const [loading, setLoading] = useState(false);

	const readFiles = useCallback(async (files: File[]) => {
		const javaFiles = files.filter((f) => f.name.toLowerCase().endsWith(".java"));
		if (!javaFiles.length) {
			message.warning("请选择 .java 文件");
			return;
		}
		const loaded: {name: string; content: string}[] = [];
		for (const file of javaFiles) {
			loaded.push({name: file.name, content: await file.text()});
		}
		setSources((prev) => [...prev, ...loaded]);
		setInput((prev) => {
			const chunk = loaded.map((f) => f.content).join("\n\n");
			return prev.trim() ? `${prev.trim()}\n\n${chunk}` : chunk;
		});
		message.success(`已加载 ${javaFiles.length} 个文件`);
	}, []);

	const handleConvert = async () => {
		const content = input.trim();
		if (!content) {
			message.warning("请粘贴 Java 代码或选择 .java 文件");
			return;
		}
		setLoading(true);
		setErrors([]);
		try {
			const payload =
				sources.length > 0
					? sources.map((s) => ({name: s.name, content: s.content}))
					: [{content, name: "input.java"}];
			const res = await codeConvert.javaToDts(payload);
			if (res.code === 200 && res.result) {
				setOutput(res.result.dts);
				setErrors(res.result.errors ?? []);
				if (res.result.errors?.length) {
					message.warning("部分输入解析失败，请查看提示");
				} else {
					message.success("转换完成");
				}
			} else {
				message.error(res.message || "转换失败");
				setOutput("");
			}
		} catch {
			message.error("请求失败");
		} finally {
			setLoading(false);
		}
	};

	const handleClear = () => {
		setInput("");
		setSources([]);
		setOutput("");
		setErrors([]);
	};

	const handleCopy = async () => {
		if (!output.trim()) {
			message.warning("暂无结果可复制");
			return;
		}
		try {
			await navigator.clipboard.writeText(output);
			message.success("已复制到剪贴板");
		} catch {
			message.error("复制失败");
		}
	};

	const handleDownload = () => {
		if (!output.trim()) {
			message.warning("暂无结果可下载");
			return;
		}
		const blob = new Blob([output], {type: "text/plain;charset=utf-8"});
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = "types.d.ts";
		a.click();
		URL.revokeObjectURL(url);
	};

	const menuItems: MenuProps["items"] = CONVERT_MENU.map((item) => ({
		key: item.key,
		label: item.label
	}));

	return (
		<div className="code-convert-page">
			<Flex align="center" gap="middle" className="code-convert-page-header shrink-0">
				<Link to="/">
					<Button icon={<ArrowLeftOutlined />}>返回</Button>
				</Link>
				<Typography.Title level={4} style={{margin: 0}}>
					代码转换
				</Typography.Title>
			</Flex>

			<Flex className="code-convert-page-body flex-1" gap="middle">
				<Menu
					className="code-convert-menu shrink-0"
					mode="inline"
					selectedKeys={[kind]}
					items={menuItems}
					onClick={({key}) => setKind(key as ConvertKind)}
				/>

				<Flex vertical className="code-convert-workspace flex-1" gap="middle">
					<Flex wrap="wrap" gap="small" align="center">
						<Button type="primary" icon={<SwapOutlined />} loading={loading} onClick={() => void handleConvert()}>
							转换
						</Button>
						<Upload
							multiple
							showUploadList={false}
							accept=".java,text/plain"
							beforeUpload={() => false}
							onChange={({fileList}) => {
								const files = fileList.map((f) => f.originFileObj).filter(Boolean) as File[];
								if (files.length) void readFiles(files);
							}}
						>
							<Button>选择 .java 文件</Button>
						</Upload>
						<Button icon={<CopyOutlined />} onClick={() => void handleCopy()} disabled={!output}>
							复制
						</Button>
						<Button icon={<DownloadOutlined />} onClick={handleDownload} disabled={!output}>
							下载 .d.ts
						</Button>
						<Button icon={<ClearOutlined />} onClick={handleClear}>
							清空
						</Button>
						{sources.length > 0 && (
							<Typography.Text type="secondary">
								已加载文件：{sources.map((s) => s.name).join(", ")}
							</Typography.Text>
						)}
					</Flex>

					{errors.length > 0 && (
						<Alert
							type="warning"
							showIcon
							message="部分输入未能解析"
							description={
								<ul style={{margin: 0, paddingLeft: 20}}>
									{errors.map((e, i) => (
										<li key={i}>
											{e.name ? `${e.name}: ` : ""}
											{e.message}
										</li>
									))}
								</ul>
							}
						/>
					)}

					<Flex vertical className="code-convert-editor-pane flex-1" gap="small">
						<Typography.Text strong>Java 输入</Typography.Text>
						<TextArea
							className="code-convert-textarea flex-1"
							value={input}
							onChange={(e) => {
								setInput(e.target.value);
								setSources([]);
							}}
							placeholder="粘贴 Java 代码，或通过上方按钮选择多个 .java 文件（内容会合并到此处）"
							spellCheck={false}
						/>
					</Flex>

					<Flex vertical className="code-convert-editor-pane flex-1" gap="small">
						<Typography.Text strong>TypeScript 声明输出（.d.ts）</Typography.Text>
						<TextArea
							className="code-convert-textarea flex-1"
							value={output}
							readOnly
							placeholder="转换结果将显示在这里"
							spellCheck={false}
						/>
					</Flex>
				</Flex>
			</Flex>
		</div>
	);
}
