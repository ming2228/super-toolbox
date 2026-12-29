import {useParserWarmup} from "../http/useParserWarmup.ts";
import {copyToClipboard} from "../utils/utils.ts";
import {saveDownload} from "../utils/saveDownload.ts";
import {browserParsing, convertJava} from "../parsing/dispatch.ts";
import {useCallback, useEffect, useRef, useState} from "react";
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
	useParserWarmup("java");
	const [kind, setKind] = useState<ConvertKind>("javaToDts");
	const [input, setInput] = useState("");
	const [sources, setSources] = useState<{name: string; content: string}[]>([]);
	const [output, setOutput] = useState("");
	const [errors, setErrors] = useState<{name?: string; message: string}[]>([]);
	const [loading, setLoading] = useState(false);
	const current = useRef<AbortController | null>(null);
	useEffect(() => () => current.current?.abort(), []);
	const cancel = () => {
		current.current?.abort();
		setLoading(false);
	};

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
		setSources((prev) => prev.length || !input.trim() ? [...prev, ...loaded] : [{name: "input.java", content: input}, ...loaded]);
		setInput((prev) => {
			const chunk = loaded.map((f) => f.content).join("\n\n");
			return prev.trim() ? `${prev.trim()}\n\n${chunk}` : chunk;
		});
		message.success(`已加载 ${javaFiles.length} 个文件`);
	}, [input]);

	const handleConvert = async () => {
		const content = input.trim();
		if (!content) {
			message.warning("请粘贴 Java 代码或选择 .java 文件");
			return;
		}
		current.current?.abort();
		const controller = current.current = new AbortController();
		setLoading(true);
		setErrors([]);
		try {
			const payload =
				sources.length > 0
					? sources.map((s) => ({name: s.name, content: s.content}))
					: [{content, name: "input.java"}];
			const res = browserParsing()
				? {code: 200, message: "", result: await convertJava(payload, controller.signal)}
				: await codeConvert.javaToDts(payload);
			if (controller.signal.aborted) return;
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
			if (!controller.signal.aborted) message.error(browserParsing() ? "本地转换失败，未上传源码" : "请求失败");
		} finally {
			if (current.current === controller) setLoading(false);
		}
	};

	const handleClear = () => {
		cancel();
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
			await copyToClipboard(output);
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
		void saveDownload(blob, "types.d.ts");
	};

	const menuItems: MenuProps["items"] = CONVERT_MENU.map((item) => ({
		key: item.key,
		label: item.label
	}));

	return (
		<div className="code-convert-page">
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
							beforeUpload={(file, files) => {
								if (file === files[0]) {
									cancel();
									void readFiles(files).catch(() => message.error("读取文件失败"));
								}
								return Upload.LIST_IGNORE;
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
								cancel();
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
