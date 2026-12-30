import {useEffect, useMemo, useRef, useState} from "react";
import {App, Button, ConfigProvider, Dropdown, Flex, Modal, Popover, Segmented, Select, Spin, Typography, theme} from "antd";
import {
	CodeOutlined, CopyOutlined, DeleteOutlined, DownOutlined, FileAddOutlined, FullscreenExitOutlined,
	FullscreenOutlined, HistoryOutlined, PlayCircleOutlined, StarFilled, StarOutlined, StopOutlined
} from "@ant-design/icons";
import {JSON_PREVIEW_INLINE_LIMIT} from "../../utils/jsonFormatAsync.ts";
import {userStorage} from "../../utils/userStorage.ts";
import {copyToClipboard} from "../../utils/utils.ts";
import ScriptDependencies from "./ScriptDependencies.tsx";
import ScriptVariables from "./ScriptVariables.tsx";
import {crossFieldFilter} from "./databaseVariables.ts";
import RuntimeControls from "./RuntimeControls.tsx";
import ScriptJsonPreview from "./ScriptJsonPreview.tsx";
import ScriptCode from "./ScriptCode.tsx";
import {formatSource, languages, runScript, type Language} from "./scriptEngine.ts";
import {sameScript, toggleFavorite, type Script} from "./scriptFavorites.ts";
import "./ScriptDialog.css";
import type {ExportPlan} from "../../http/databaseExport.ts";
import type {DatabaseRow} from "../../../../shared/databaseManager.ts";
import type {Evaluated, Field, Mode, Rule} from "../databaseScripts.ts";
import {previewRows, resultCellsForCopy} from "../databasePreview.ts";
import {databaseCellText} from "../databaseColumnFilter.tsx";
import DatabaseScriptPreview from "../DatabaseScriptPreview.tsx";
import type {LoadDatabaseCellText} from "../DatabaseCellPreview.tsx";

interface Props {
	initialScript?:Script;
	onScript?:(script:Script)=>void;
	source: string;
	onClose: () => void;
	onApply?: (text: string) => void;
	onCreate?: (text: string) => Promise<void>;
	database?: {exportPlan?:ExportPlan; exportOffset?:number; index:number; page:number; mode:Mode; fields: Field[]; rows:readonly DatabaseRow[]; scope:ReadonlySet<DatabaseRow>; selected?:Rule; loadCellText:LoadDatabaseCellText; apply:(rule:Evaluated)=>void};
}

type Shelf = "history" | "favorites";
type Outcome = {result?: string; logs: string[]; error?: string; line?: number; elapsed: number; rule?:Evaluated};

const firstTen = "return Array.isArray(data) ? data.slice(0, 10) : data;";
const extractResults = "return data.map(item => item.result ?? null);";
const precisionExample = `// 长整数用 n 后缀，精确小数用字符串创建
const id = 9007199254740993n;
const total = decimal("0.1").plus("0.2");
return { id: id + 1n, total };`;
const exampleNames = ["原样返回", "包装为对象", "取数组前 10 项", "提取数组中每项的 result", "长整数与精确小数"];
const examples: Record<Language, string[]> = {
	javascript: ["return data;", "return { value: data };", firstTen, extractResults, precisionExample],
	typescript: ["return data;", "const value: unknown = data;\nreturn { value };", firstTen, extractResults, precisionExample],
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

export default function ScriptDialog({source, onClose, onApply, onCreate, database,initialScript,onScript}: Props) {
	const {message} = App.useApp();
	const {token} = theme.useToken();
	const [expanded, setExpanded] = useState(false);
	const initial = database?.selected ?? (initialScript && Object.hasOwn(examples,initialScript.language) ? {...initialScript,typed:true} : undefined);
	const [language, setLanguage] = useState<Language>(initial?.language ?? "javascript");
	const [drafts, setDrafts] = useState<Partial<Record<Language, string>>>(initial ? {[initial.language]:initial.code} : {});
	const [typed,setTyped] = useState(initial?.typed ?? true);
	const field = database?.fields[database.index];
	const filtering = database?.mode === "filter";
	const js = language === "javascript" || language === "typescript";
	const identity = examples[language][0];
	const defaultCode = filtering ? {
		javascript:"return data !== null;", typescript:"return data !== null;", python:"return data is not None",
		lua:"return data ~= null", php:"return $data !== null;", ruby:"return !data.nil?"
	}[language] : identity;
	const code = drafts[language] ?? defaultCode;
	const samples = database ? [
		{label:filtering ? "排除空值" : "原样返回", code:defaultCode},
		{label:filtering ? "按原值判断真假" : "查看原始值",code:language === "php" ? "return $raw;" : "return raw"},
		...(js ? filtering ? [
			{label:"包含关键词",code:'return data?.includes("深圳");'},
			{label:"跨字段判断",code:crossFieldFilter}
		] : [
			{label:"提取 JSON 字段",code:"return data.address.city;"},
			{label:"秒级时间戳",code:'return dayjs.unix(Number(data)).format("YYYY-MM-DD HH:mm:ss");'},
			{label:"分转元",code:"return decimal(raw).div(100).toFixed(2);"}
		] : [])
	] : examples[language].map((code,i) => ({label:exampleNames[i],code}));
	const [library, setLibrary] = useState(() => ({history: readShelf("history"), favorites: readShelf("favorites")}));
	const [shelf, setShelf] = useState<Shelf>("history");
	const [open, setOpen] = useState(false);
	const [tab, setTab] = useState<"source" | "result" | "logs">("result");
	const [preview, setPreview] = useState<{source:string; text?:string; error?:string}>();
	const showSource = tab === "source";
	useEffect(() => {
		if (database || !showSource || preview?.source === source) return;
		const controller = new AbortController();
		void formatSource(source,controller.signal).then(text => {
			if (!controller.signal.aborted) setPreview({source,text});
		}).catch(error => {
			if (!controller.signal.aborted) setPreview({source,error:error instanceof Error ? error.message : "源数据格式化失败"});
		});
		return () => controller.abort();
	}, [showSource, source, preview, database]);
	const [ready, setReady] = useState(false);
	const [running, setRunning] = useState(false);
	const [stopped, setStopped] = useState(false);
	const [creating, setCreating] = useState(false);
	const [outcome, setOutcome] = useState<Outcome>();
	const [copying, setCopying] = useState(false);
	const copyController = useRef<AbortController | null>(null);
	useEffect(() => () => copyController.current?.abort(), [outcome]);
	const tableRows = useMemo(() => {
		if (!database || (!showSource && !outcome?.rule)) return;
		const evaluation = showSource ? undefined : outcome?.rule?.evaluation;
		return previewRows(database.rows,database.page,database.index,evaluation?.values,evaluation?.scope);
	},[database,showSource,outcome]);
	const active = useRef<AbortController | null>(null);
	const currentScript = {language, code};
	const latest = useRef({onScript,code,language});
	latest.current = {onScript,code,language};
	useEffect(()=>()=>{
		const value = latest.current;
		if(value.code !== (initialScript?.code ?? identity) || value.language !== (initialScript?.language ?? "javascript"))
			value.onScript?.({language:value.language,code:value.code});
	},[]);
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

	function favoriteButton(target: Script, compact = false) {
		const starred = library.favorites.some(item => sameScript(item, target));
		const label = starred ? "取消收藏" : "收藏";
		return <Button type={compact ? "text" : "default"} disabled={!target.code.trim()}
			title={label} aria-label={label} aria-pressed={starred}
			icon={starred ? <StarFilled style={{color: token.colorWarning}} /> : <StarOutlined />}
			onClick={() => saveShelf("favorites", toggleFavorite(library.favorites, target))}>
			{compact ? null : starred ? "已收藏" : "收藏"}
		</Button>;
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
	}, [source,database?.rows,typed]);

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
		if (onScript) onScript(currentScript);
		else saveShelf("history", [currentScript, ...library.history.filter(item => !sameScript(item, currentScript))].slice(0, 20));
		const start = performance.now();
		const elapsed = () => Math.round(performance.now() - start);
		try {
			if (database) {
				const {evaluate} = await import("../databaseScripts.ts");
				const {index,mode,rows} = database;
				const rule = {language,code,index,mode,typed};
				const evaluation = database.exportPlan
					? await (await import("../../http/databaseExportProcessing.ts")).previewExportRule(
						rows,database.exportOffset ?? 0,database.exportPlan,rule,controller.signal,database.loadCellText)
					: await evaluate(rows,database.fields,rule,controller.signal,database.loadCellText,filtering ? undefined : database.scope);
				if (!controller.signal.aborted) {
					setOutcome({logs:evaluation.logs,elapsed:elapsed(),
						rule:{...rule,source:rows,evaluation}});
					setTab("result");
				}
				return;
			}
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

	async function copyResult() {
		if (copying) return;
		const controller = new AbortController();
		copyController.current = controller;
		setCopying(true);
		try {
			const rule = outcome?.rule;
			const text = database && rule
				? (await resultCellsForCopy(rule,database.page,controller.signal,database.loadCellText)).map(databaseCellText).join("\n")
				: result;
			if (text === undefined || controller.signal.aborted) return;
			await copyToClipboard(text);
			message.success("已复制完整结果");
		} catch (error) {
			if (!controller.signal.aborted) message.error(error instanceof Error ? "复制失败：" + error.message : "复制失败");
		} finally {
			copyController.current = null;
			setCopying(false);
		}
	}

	async function create() {
		if (!canUse) return;
		setCreating(true);
		try {
			await onCreate?.(result);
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
				{shelf === "history" && favoriteButton(item, true)}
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
			<CodeOutlined style={{color: token.colorPrimary}} />{!database ? "脚本转换与过滤" : filtering ? "脚本过滤" : "脚本转换"}
			{field && <Typography.Text ellipsis style={{maxWidth:"60%"}}>{field.name} · {field.type.toUpperCase()}</Typography.Text>}
			<Button type="text" style={{marginLeft: "auto"}} title={expanded ? "还原" : "最大化"}
				icon={expanded ? <FullscreenExitOutlined /> : <FullscreenOutlined />} onClick={() => setExpanded(!expanded)} />
		</Flex>}
		footer={<Flex wrap gap={8} align="center" justify="end">
			<Typography.Text role="status" type={outcome?.error ? "danger" : outcome ? "success" : "secondary"} style={{marginRight: "auto"}}>
				{running ? "正在运行…" : stopped ? "已停止" : outcome ? (outcome.error ? "运行失败" : "运行成功") + " · " + outcome.elapsed + " ms" : "仅运行可信脚本，运行后可预览结果"}
			</Typography.Text>
			<Button disabled={database ? !outcome?.rule : !canUse} loading={copying} icon={<CopyOutlined />} onClick={copyResult}>复制结果</Button>
			{database ? <>
				{outcome?.rule && <Typography.Text>{database.exportPlan ? "预览结果" : filtering ? "本列通过" : "转换成功"} {outcome.rule.evaluation.values.size} / {outcome.rule.evaluation.scope?.size ?? database.rows.length} 行</Typography.Text>}
				<Button type="primary" disabled={!outcome?.rule || outcome.rule.source !== database.rows || outcome.rule.typed !== typed}
					onClick={() => outcome?.rule && database.apply(outcome.rule)}>{filtering ? "应用过滤" : "应用转换"}</Button>
			</> : <>
				<Button disabled={!canUse} loading={creating} icon={<FileAddOutlined />} onClick={create}>新建文档</Button>
				<Button type="primary" disabled={!canUse} onClick={() => canUse && onApply?.(result)}>应用到当前文档</Button>
			</>}
		</Flex>}>
		<ConfigProvider getPopupContainer={node => node?.closest<HTMLElement>(".ant-modal-container") ?? document.body}>
		<div className="json-script-layout">
			<Flex align="center" gap={8} wrap>
				<Select<Language> aria-label="脚本语言" style={{width: 138}} value={language} onChange={value => load(value)}
					options={Object.entries(languages).map(([value, label]) => ({value, label}))} />
				<Dropdown trigger={["click"]} menu={{
					items: samples.map(({label}, i) => ({key: String(i), label})),
					onClick: ({key}) => load(language, samples[Number(key)].code)
				}}>
					<Button>示例 <DownOutlined /></Button>
				</Dropdown>
				{favoriteButton(currentScript)}
				<Popover trigger="click" placement="bottom" open={open} onOpenChange={setOpen} content={libraryPanel}>
					<Button icon={<HistoryOutlined />}>脚本库</Button>
				</Popover>
				<RuntimeControls language={language} onReady={setReady} />
				{database && <Segmented value={typed ? "自动映射" : "原始值"} options={["自动映射","原始值"]}
					onChange={v => setTyped(v === "自动映射")} />}
				{(language === "javascript" || language === "typescript") && <Popover content={<div>
					<div>超出安全范围的整数读为 <code>bigint</code>，加一用 <code>id + 1n</code>。</div>
					<div>无法精确表示的小数读为 <code>Decimal</code>。精确计算用 <code>decimal("0.1").plus("0.2")</code>。</div>
					<div>Decimal 运算默认保留 80 位有效数字，返回值直接输出为 JSON 数字。</div>
				</div>}>
					<Button type="link" size="small">数字精度</Button>
				</Popover>}
			</Flex>
			<div className="json-script-main">
				<section style={{borderColor: token.colorBorderSecondary}}>
					<div className="json-script-bar" style={{background: token.colorFillAlter}}>
						{database ? <Typography.Text type="secondary">
							{database.exportPlan ? filtering
								? "假值隐藏整行，异常时" + (database.exportPlan.discardFilterErrors ? "丢弃。" : "保留。")
								: database.exportPlan.keepTransformErrors ? "转换异常保留原值。" : "转换异常按数据库 NULL 处理。"
								: filtering ? "返回真值保留行，假值或异常隐藏整行。" : "转换失败保留原值。应用后本列只读。"}
						</Typography.Text> : <Typography.Text type="secondary">输入变量 <code>{language === "php" ? "$data" : "data"}</code>，用 <code>return</code> 返回转换结果{language === "lua" && "，用 array() 表示空数组，null 表示空值"}{language === "php" && "，用 -> 读取对象字段"}</Typography.Text>}
						{running ? <Button danger className="json-script-run" icon={<StopOutlined />} onClick={stop}>停止</Button>
							: <Button type="primary" title="Ctrl / ⌘ + Enter" className="json-script-run" icon={<PlayCircleOutlined />} disabled={!ready || !code.trim() || creating}
								onClick={run}>运行</Button>}
					</div>
					{database && <ScriptVariables key={"variables-"+language} {...database} language={language} typed={typed} />}
					<ScriptDependencies key={language} language={language} />
					<div className="json-script-code">
						<ScriptCode language={language} code={code} source={source} fields={database?.fields} line={outcome?.line} onRun={run}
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
					{database && field && tableRows && (showSource || tab === "result") ?
						<DatabaseScriptPreview key={tab} name={field.name} rows={tableRows} transform={!showSource && !filtering} loadCellText={database.loadCellText} />
						: showSource ? preview?.source !== source ? <Spin className="json-script-placeholder" />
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
