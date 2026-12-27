import {useEffect, useRef, useState} from "react";
import {App, Button, ConfigProvider, Dropdown, Flex, Modal, Popover, Segmented, Select, Spin, Typography, theme} from "antd";
import {
	CodeOutlined, CopyOutlined, DeleteOutlined, DownOutlined, FileAddOutlined, FullscreenExitOutlined,
	FullscreenOutlined, HistoryOutlined, PlayCircleOutlined, StarFilled, StarOutlined, StopOutlined
} from "@ant-design/icons";
import {JSON_PREVIEW_INLINE_LIMIT} from "../../utils/jsonFormatAsync.ts";
import {userStorage} from "../../utils/userStorage.ts";
import {copyToClipboard} from "../../utils/utils.ts";
import RuntimeControls from "./RuntimeControls.tsx";
import ScriptJsonPreview from "./ScriptJsonPreview.tsx";
import ScriptCode from "./ScriptCode.tsx";
import {formatSource, languages, runScript, type Language} from "./scriptEngine.ts";
import "./ScriptDialog.css";

interface Props {
	source: string;
	onClose: () => void;
	onApply: (text: string) => void;
	onCreate: (text: string) => Promise<void>;
}

type Script = {language: Language; code: string};
type Shelf = "history" | "favorites";
type Outcome = {result?: string; logs: string[]; error?: string; line?: number; elapsed: number};

const firstTen = "return Array.isArray(data) ? data.slice(0, 10) : data;";
const extractResults = "return data.map(item => item.result ?? null);";
const examples: Record<Language, string[]> = {
	javascript: ["return data;", "return { value: data };", firstTen, extractResults],
	typescript: ["return data;", "const value: unknown = data;\nreturn { value };", firstTen, extractResults],
	python: ["return data", "return {\"value\": data}", "return data[:10] if isinstance(data, list) else data",
		'return [item.get("result") for item in data]'],
	lua: ["return data", "return { value = data }",
		"if type(data) ~= 'table' or #data <= 10 then return data end\nfor i = #data, 11, -1 do\n  data[i] = nil\nend\nreturn data",
		"local out = array()\nfor i, item in ipairs(data) do\n  out[i] = item.result\n  if out[i] == nil then out[i] = null end\nend\nreturn out"],
	php: ["return $data;", "return ['value' => $data];", "return is_array($data) ? array_slice($data, 0, 10) : $data;",
		"return array_map(fn($item) => $item->result ?? null, $data);"],
	ruby: ["return data", "return { 'value' => data }", "return data.is_a?(Array) ? data.first(10) : data",
		'return data.map { |item| item["result"] }']
};

function readShelf(shelf: Shelf): Script[] {
	try {
		const values = JSON.parse(userStorage.getItem("json-script:" + shelf) ?? "[]");
		return Array.isArray(values) ? values.filter(item => item && typeof item.language === "string"
			&& Object.hasOwn(languages, item.language) && typeof item.code === "string") : [];
	} catch {
		return [];
	}
}

function LogPreview({text}: {text: string}) {
	return <>
		<pre className="json-script-preview">{text.slice(0, JSON_PREVIEW_INLINE_LIMIT)}</pre>
		{text.length > JSON_PREVIEW_INLINE_LIMIT && <Typography.Text type="secondary" className="json-script-note">
			仅预览前 {JSON_PREVIEW_INLINE_LIMIT.toLocaleString()} 个字符，操作使用完整内容
		</Typography.Text>}
	</>;
}

export default function ScriptDialog({source, onClose, onApply, onCreate}: Props) {
	const {message} = App.useApp();
	const {token} = theme.useToken();
	const [expanded, setExpanded] = useState(false);
	const [language, setLanguage] = useState<Language>("javascript");
	const [drafts, setDrafts] = useState<Partial<Record<Language, string>>>({});
	const code = drafts[language] ?? examples[language][0];
	const [library, setLibrary] = useState(() => ({history: readShelf("history"), favorites: readShelf("favorites")}));
	const [shelf, setShelf] = useState<Shelf>("history");
	const [open, setOpen] = useState(false);
	const [tab, setTab] = useState<"source" | "result" | "logs">("result");
	const [preview, setPreview] = useState<{source:string; text?:string; error?:string}>();
	const showSource = tab === "source";
	useEffect(() => {
		if (!showSource || preview?.source === source) return;
		const controller = new AbortController();
		void formatSource(source,controller.signal).then(text => {
			if (!controller.signal.aborted) setPreview({source,text});
		}).catch(error => {
			if (!controller.signal.aborted) setPreview({source,error:error instanceof Error ? error.message : "源数据格式化失败"});
		});
		return () => controller.abort();
	}, [showSource, source, preview]);
	const [ready, setReady] = useState(false);
	const [running, setRunning] = useState(false);
	const [stopped, setStopped] = useState(false);
	const [creating, setCreating] = useState(false);
	const [outcome, setOutcome] = useState<Outcome>();
	const active = useRef<AbortController | null>(null);
	const matches = (item: Script) => item.language === language && item.code === code;
	const starred = library.favorites.some(matches);
	const result = outcome?.result;
	const canUse = result !== undefined && !creating;

	function saveShelf(key: Shelf, items: Script[]) {
		setLibrary(prev => ({...prev, [key]: items}));
		try {
			userStorage.setItem("json-script:" + key, JSON.stringify(items));
		} catch {
			message.warning("本地存储不可用，本次脚本记录仅在弹窗内保留");
		}
	}

	function stop() {
		setStopped(!!active.current);
		active.current?.abort();
		active.current = null;
		setRunning(false);
		setOutcome(undefined);
		setTab(previous => previous === "source" ? "source" : "result");
	}

	useEffect(() => {
		stop();
		return () => active.current?.abort();
	}, [source]);

	function load(next: Language, text?: string) {
		stop();
		if (language !== next) setReady(false);
		setLanguage(next);
		if (text !== undefined) setDrafts(prev => ({...prev, [next]: text}));
		setOpen(false);
	}

	async function run() {
		if (!ready || active.current || creating || !code.trim()) return;
		const controller = new AbortController();
		active.current = controller;
		setRunning(true);
		setStopped(false);
		setOutcome(undefined);
		setTab("result");
		saveShelf("history", [{language, code}, ...library.history.filter(item => !matches(item))].slice(0, 20));
		const start = performance.now();
		const elapsed = () => Math.round(performance.now() - start);
		try {
			const {result, logs} = await runScript(language, code, source, controller.signal);
			if (!controller.signal.aborted) {
				setOutcome({result, logs, elapsed: elapsed()});
				setTab("result");
			}
		} catch (reason) {
			if (controller.signal.aborted) return;
			const error = reason as Error & {line?: number; logs?: string[]};
			setOutcome({error: error?.message || "脚本运行失败", logs: error?.logs ?? [], line: error?.line, elapsed: elapsed()});
			setTab("logs");
		} finally {
			if (active.current === controller) {
				active.current = null;
				setRunning(false);
			}
		}
	}

	async function create() {
		if (!canUse) return;
		setCreating(true);
		try {
			await onCreate(result);
		} catch (error) {
			message.error(error instanceof Error ? error.message : "新建文档失败");
		} finally {
			setCreating(false);
		}
	}

	const libraryPanel = <Flex vertical gap={8} className="json-script-library">
		<Segmented<Shelf> block value={shelf} onChange={setShelf} options={[
			{label: "最近运行", value: "history"}, {label: "收藏", value: "favorites"}
		]} />
		<div className="json-script-list">
			{library[shelf].map((item, index) => <Flex align="center" key={index}>
				<Button type="text" className="json-script-item" onClick={() => load(item.language, item.code)}>
					<Typography.Text type="secondary">{languages[item.language]}</Typography.Text>
					<code>{item.code.slice(0, 120)}</code>
				</Button>
				<Button type="text" title="移除" icon={<DeleteOutlined />}
					onClick={() => saveShelf(shelf, library[shelf].filter(row => row !== item))} />
			</Flex>)}
			{!library[shelf].length && <Typography.Text type="secondary">暂无脚本</Typography.Text>}
		</div>
		<Typography.Text type="secondary">本机保留最近 20 条脚本和收藏，请勿在代码中写入密钥。</Typography.Text>
	</Flex>;

	return <Modal open centered width={expanded ? "100%" : "min(1260px, 95vw)"}
		style={{maxWidth: "100%", paddingBottom: 0, margin: "0 auto"}}
		styles={{container: {height: expanded ? "100dvh" : "min(860px, 92dvh)", borderRadius: expanded ? 0 : undefined,
			display: "flex", flexDirection: "column", padding: 16, overflowY: "auto"}, body: {flex: 1, minHeight: 330, display: "flex"}}}
		mask={{closable: false}} keyboard={!creating} closable={!creating} onCancel={onClose}
		title={<Flex align="center" gap={8} style={{marginRight: 40}}>
			<CodeOutlined style={{color: token.colorPrimary}} />脚本转换
			<Button type="text" style={{marginLeft: "auto"}} title={expanded ? "还原" : "最大化"}
				icon={expanded ? <FullscreenExitOutlined /> : <FullscreenOutlined />} onClick={() => setExpanded(!expanded)} />
		</Flex>}
		footer={<Flex wrap gap={8} align="center" justify="end">
			<Typography.Text role="status" type={outcome?.error ? "danger" : outcome ? "success" : "secondary"} style={{marginRight: "auto"}}>
				{running ? "正在运行…" : stopped ? "已停止" : outcome ? (outcome.error ? "运行失败" : "运行成功") + " · " + outcome.elapsed + " ms" : "仅运行可信脚本，运行后可预览结果"}
			</Typography.Text>
			<Button disabled={!canUse} icon={<CopyOutlined />} onClick={() => canUse && copyToClipboard(result).then(
				() => message.success("已复制完整结果"), () => message.error("复制失败")
			)}>复制结果</Button>
			<Button disabled={!canUse} loading={creating} icon={<FileAddOutlined />} onClick={create}>新建文档</Button>
			<Button type="primary" disabled={!canUse} onClick={() => canUse && onApply(result)}>应用到当前文档</Button>
		</Flex>}>
		<ConfigProvider getPopupContainer={node => node?.closest<HTMLElement>(".ant-modal-container") ?? document.body}>
		<div className="json-script-layout">
			<Flex align="center" gap={8} wrap>
				<Select<Language> aria-label="脚本语言" style={{width: 138}} value={language} onChange={value => load(value)}
					options={Object.entries(languages).map(([value, label]) => ({value, label}))} />
				<Dropdown trigger={["click"]} menu={{
					items: ["原样返回", "包装为对象", "取数组前 10 项", "提取数组中每项的 result"].map((label, i) => ({key: String(i), label})),
					onClick: ({key}) => load(language, examples[language][Number(key)])
				}}>
					<Button>示例 <DownOutlined /></Button>
				</Dropdown>
				<Button disabled={!code.trim()} icon={starred ? <StarFilled style={{color: token.colorWarning}} /> : <StarOutlined />}
					onClick={() => saveShelf("favorites", starred ? library.favorites.filter(item => !matches(item)) : [{language, code}, ...library.favorites])}>
					{starred ? "已收藏" : "收藏"}
				</Button>
				<Popover trigger="click" placement="bottom" open={open} onOpenChange={setOpen} content={libraryPanel}>
					<Button icon={<HistoryOutlined />}>脚本库</Button>
				</Popover>
				<RuntimeControls language={language} onReady={setReady} />
			</Flex>
			<div className="json-script-main">
				<section style={{borderColor: token.colorBorderSecondary}}>
					<div className="json-script-bar" style={{background: token.colorFillAlter}}>
						<Typography.Text type="secondary">输入变量 <code>{language === "php" ? "$data" : "data"}</code>，用 <code>return</code> 返回转换结果{language === "lua" && "，用 array() 表示空数组，null 表示空值"}{language === "php" && "，用 -> 读取对象字段"}</Typography.Text>
						{running ? <Button danger className="json-script-run" icon={<StopOutlined />} onClick={stop}>停止</Button>
							: <Button type="primary" title="Ctrl / ⌘ + Enter" className="json-script-run" icon={<PlayCircleOutlined />} disabled={!ready || !code.trim() || creating}
								onClick={run}>运行</Button>}
					</div>
					<div className="json-script-code">
						<ScriptCode language={language} code={code} source={source} line={outcome?.line} onRun={run}
							onChange={text => {if (text !== code) load(language, text);}} />
					</div>
				</section>
				<section style={{borderColor: token.colorBorderSecondary}}>
					<div className="json-script-bar" style={{background: token.colorFillAlter}}>
						<Segmented value={tab} onChange={setTab} options={[
							{value: "result", label: "结果预览"}, {value: "source", label: "源数据"},
							{value: "logs", label: outcome?.logs.length ? "日志 (" + outcome.logs.length + ")" : "日志"}
						]} />
					</div>
					{showSource ? preview?.source !== source ? <Spin className="json-script-placeholder" />
						: preview.text !== undefined ? <ScriptJsonPreview key="source" text={preview.text} />
						: <Typography.Text type="danger" className="json-script-placeholder">{preview.error}</Typography.Text>
						: running ? <Spin className="json-script-placeholder" />
						: tab === "logs" ? <>
							{outcome?.error && <pre role="alert" className="json-script-error" style={{color: token.colorError, background: token.colorErrorBg}}>
								{outcome.line ? "第 " + outcome.line + " 行 · " : ""}{outcome.error}
							</pre>}
							<LogPreview text={outcome?.logs.length ? outcome.logs.join("\n") : "暂无日志"} />
						</> : result !== undefined ? <ScriptJsonPreview key="result" text={result} />
							: <Typography.Text className="json-script-placeholder" type="secondary">{outcome?.error ? "运行失败，请查看日志" : "等待运行"}</Typography.Text>}
				</section>
			</div>
		</div>
		</ConfigProvider>
	</Modal>;
}
