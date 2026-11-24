import {useEffect, useRef, useState, type FormEvent, type ReactNode} from "react";
import {
	ClockCircleOutlined, DeleteOutlined, FileTextOutlined, FolderOpenOutlined, SearchOutlined, StopOutlined,
} from "@ant-design/icons";
import {Alert, App, Button, Empty, Input, InputNumber, Modal, Pagination, Popover, Select, Spin, Tooltip, type InputRef} from "antd";
import {useKeepAliveActive} from "../layout/keepAliveActive";
import {
	DEFAULT_LOG_TIME_RANGE_MINUTES, LOG_PAGE_SIZE, isLogDateOnly, logPageOfLine,
	type LogLine, type LogPage, type LogQuery, type LogSearch, type LogSearchRow, type LogTimeCandidate,
} from "../utils/logAnalyzer";
import {LogAnalyzerWorker} from "../utils/logAnalyzerWorker";
import {logFilePickers, openLogDirectory, openLogFile, pickLogFile, refreshLogSource, type LogSource} from "../utils/logFileSources";
import {createLogSearchCache} from "../utils/logSearchCache";
import "./LogAnalyzerPage.css";

const RESULT_PAGE_SIZE = 25;
const numberFormat = new Intl.NumberFormat("zh-CN");
const sizeFormat = new Intl.NumberFormat("zh-CN", {maximumFractionDigits: 1});
const paginationLocale = {jump_to: "跳至", page: "页", prev_page: "上一页", next_page: "下一页"};
type Scope = "file" | "directory";
type Target = {fileId: number; page: number; line?: number};
type LogHeaderState = {openButtons: ReactNode; loading: boolean; error: string; supported: boolean};

function formatSize(bytes: number) {
	if (bytes < 1024) return bytes + " B";
	if (bytes < 1024 ** 2) return sizeFormat.format(bytes / 1024) + " KB";
	return sizeFormat.format(bytes / 1024 ** 2) + " MB";
}

function isCanceled(error: unknown) {
	return error instanceof DOMException && error.name === "AbortError";
}

function errorMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

function HighlightedLine({line}: {line: LogLine}) {
	if (!line.ranges?.length) return line.text;
	let cursor = 0;
	return <>
		{line.ranges.map(([start, end]) => {
			const before = line.text.slice(cursor, start);
			cursor = end;
			return <span key={start}>{before}<mark>{line.text.slice(start, end)}</mark></span>;
		})}
		{line.text.slice(cursor)}
	</>;
}

function LogHeader({openButtons, loading, error, supported, sourceLabel, onClearCache, clearing}: LogHeaderState & {
	sourceLabel?: string;
	onClearCache?: () => void;
	clearing?: boolean;
}) {
	return <>
		<header className="log-analyzer-header">
			<h1>日志分析</h1>
			<div>
				{openButtons}
				<Button icon={<DeleteOutlined />} disabled={loading || !onClearCache} loading={clearing}
					onClick={onClearCache}>清除搜索缓存</Button>
			</div>
			{sourceLabel && <span className="log-analyzer-source" title={sourceLabel}>{sourceLabel}</span>}
			{loading && <Spin size="small" />}
		</header>
		{!supported && <Alert title="请使用 Chrome 或 Edge，并通过 localhost 或 HTTPS 打开工具集" type="warning" showIcon />}
		{error && <Alert title={error} type="error" showIcon />}
	</>;
}

function LogWorkspace({initialSource, header}: {initialSource: LogSource; header: LogHeaderState}) {
	const active = useKeepAliveActive();
	const {message} = App.useApp();
	const [source, setSource] = useState(initialSource);
	const [worker, setWorker] = useState<LogAnalyzerWorker | null>(null);
	const [workerVersion, setWorkerVersion] = useState(0);
	const [target, setTarget] = useState<Target>({fileId: 0, page: 1});
	const [preview, setPreview] = useState<{target: Target; data: LogPage}>();
	const [previewError, setPreviewError] = useState("");
	const [scope, setScope] = useState<Scope>("file");
	const [query, setQuery] = useState<LogQuery>({text: "", regex: false, caseSensitive: false});
	const [search, setSearch] = useState<LogSearch>();
	const [tab, setTab] = useState<"files" | "results">("files");
	const [resultPage, setResultPage] = useState(1);
	const [resultRows, setResultRows] = useState<{search: LogSearch; page: number; rows: LogSearchRow[]}>();
	const [resultError, setResultError] = useState("");
	const [timeScope, setTimeScope] = useState<Scope>("file");
	const [timeText, setTimeText] = useState("");
	const [timeRangeMinutes, setTimeRangeMinutes] = useState<number | null>(DEFAULT_LOG_TIME_RANGE_MINUTES);
	const [time, setTime] = useState<{fileId?: number; candidates: LogTimeCandidate[]}>();
	const [timeOpen, setTimeOpen] = useState(false);
	const [activity, setActivity] = useState<{kind: "search" | "locate"; percent: number}>();
	const [actionError, setActionError] = useState("");
	const [clearOpen, setClearOpen] = useState(false);
	const [clearing, setClearing] = useState(false);
	const searchInput = useRef<InputRef>(null);
	const viewport = useRef<HTMLDivElement>(null);

	const file = source.entries[target.fileId];
	const currentPreview = preview?.target === target ? preview.data : undefined;
	const stats = preview?.target.fileId === target.fileId ? preview.data : undefined;
	const highlight = search?.files.some(entry => entry.fileId === target.fileId) ? search.query : undefined;
	const visibleRows = resultRows?.search === search && resultRows?.page === resultPage ? resultRows?.rows : undefined;
	const visibleTime = time && (time.fileId === undefined || time.fileId === target.fileId) ? time.candidates : undefined;
	const dateOnly = isLogDateOnly(timeText);
	const missingTimeRange = !dateOnly && timeRangeMinutes === null;
	const scopeOptions = [
		{value: "file", label: "当前文件"},
		{value: "directory", label: "整个文件夹", disabled: source.mode === "file"},
	];

	useEffect(() => {
		try {
			const session = new LogAnalyzerWorker(source.entries.map(entry => entry.file), source.directory);
			setWorker(session);
			return () => session.close();
		} catch (error) {
			setActionError(errorMessage(error));
		}
	}, [source, workerVersion]);

	useEffect(() => {
		if (!worker) return;
		let current = true;
		setPreviewError("");
		void worker.page(target.fileId, target.page, highlight).then(data => {
			if (current) setPreview({target, data});
		}, error => {
			if (current && !isCanceled(error)) setPreviewError(errorMessage(error));
		});
		return () => { current = false; };
	}, [worker, target, highlight]);

	useEffect(() => {
		if (!currentPreview || !active) return;
		const element = viewport.current;
		if (!element) return;
		const line = target.line && element.querySelector<HTMLElement>(`[data-line="${target.line}"]`);
		element.scrollTop = line ? Math.max(0, line.offsetTop - element.clientHeight / 2) : 0;
	}, [currentPreview, target, active]);

	useEffect(() => {
		if (!worker || !search || tab !== "results") return;
		let current = true;
		setResultError("");
		void worker.searchRows(search, (resultPage - 1) * RESULT_PAGE_SIZE, RESULT_PAGE_SIZE).then(rows => {
			if (current) setResultRows({search, page: resultPage, rows});
		}, error => {
			if (current && !isCanceled(error)) setResultError(errorMessage(error));
		});
		return () => { current = false; };
	}, [worker, search, resultPage, tab]);

	useEffect(() => {
		if (!active || clearOpen) return;
		const shortcut = (event: KeyboardEvent) => {
			if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.key.toLowerCase() !== "f") return;
			event.preventDefault();
			setScope(event.shiftKey && source.mode === "directory" ? "directory" : "file");
			searchInput.current?.focus({cursor: "all"});
		};
		window.addEventListener("keydown", shortcut, true);
		return () => window.removeEventListener("keydown", shortcut, true);
	}, [active, clearOpen, source.mode]);

	function startActivity(kind: "search" | "locate") {
		setActionError("");
		setActivity({kind, percent: 0});
		return (percent: number) => setActivity({kind, percent});
	}

	function scopedFileIds(scope: Scope) {
		return scope === "directory" ? source.entries.map((_, id) => id) : [target.fileId];
	}

	async function runSearch(event: FormEvent) {
		event.preventDefault();
		if (!worker || !query.text || activity || clearOpen) return;
		try {
			const result = await worker.search(scopedFileIds(scope), query, startActivity("search"));
			setSearch(result);
			setResultPage(1);
			setTab("results");
			setActivity(undefined);
		} catch (error) {
			if (!isCanceled(error)) {
				setActionError(errorMessage(error));
				setActivity(undefined);
			}
		}
	}

	function clearTime() {
		setTime(undefined);
		setTimeOpen(false);
	}

	async function locateTime(event: FormEvent) {
		event.preventDefault();
		if (!worker || !timeText.trim() || missingTimeRange || activity || clearOpen) return;
		clearTime();
		const fileId = timeScope === "file" ? target.fileId : undefined;
		try {
			const candidates = await worker.locate(scopedFileIds(timeScope), timeText, timeRangeMinutes, startActivity("locate"));
			setTime({fileId, candidates});
			setTimeOpen(candidates.length > 0);
			setActivity(undefined);
		} catch (error) {
			if (!isCanceled(error)) {
				setActionError(errorMessage(error));
				setActivity(undefined);
			}
		}
	}

	function stop() {
		worker?.close();
		setWorker(null);
		setWorkerVersion(version => version + 1);
		setActivity(undefined);
	}

	async function clearSearchCache() {
		if (clearing || activity) return;
		setClearing(true);
		setActionError("");
		worker?.close();
		setWorker(null);
		setSearch(undefined);
		setResultRows(undefined);
		setTab("files");
		clearTime();
		let cacheCleared = false;
		try {
			const removed = await createLogSearchCache(source.directory).clear();
			cacheCleared = true;
			const refreshed = await refreshLogSource(source);
			const fileId = Math.max(0, refreshed.entries.findIndex(entry => entry.path === file.path));
			setPreview(undefined);
			setTarget({fileId, page: 1});
			setSource(refreshed);
			void message.success(removed ? "搜索缓存已清除，日志已重新读取" : "当前目录没有搜索缓存，日志已重新读取");
		} catch (error) {
			const detail = cacheCleared ? "搜索缓存已清除，重新读取日志失败" : "清除搜索缓存失败";
			setActionError(detail + "，" + errorMessage(error));
			setWorkerVersion(version => version + 1);
		} finally {
			setClearing(false);
			setClearOpen(false);
		}
	}

	function selectFile(fileId: number) {
		if (fileId === target.fileId) return;
		setTimeOpen(false);
		setTarget({fileId, page: 1});
	}

	function jump(fileId: number, number: number) {
		setTimeOpen(false);
		setTarget({fileId, page: logPageOfLine(number), line: number});
	}

	const timeContent = (
		<div className="log-analyzer-time-results">
			{visibleTime?.map(item => (
				<button type="button" key={`${item.fileId}:${item.number}`} className="log-analyzer-item"
					onClick={() => jump(item.fileId, item.number)}>
					<strong>{item.timestamp}</strong>
					{timeScope === "directory" && <small className="log-analyzer-time-path" title={source.entries[item.fileId].path}>
						{source.entries[item.fileId].path}
					</small>}
					<small>第 {item.page} 页 · 第 {numberFormat.format(item.number)} 行</small>
				</button>
			))}
		</div>
	);

	return <>
		<LogHeader {...header} sourceLabel={source.label} clearing={clearing}
			onClearCache={activity || clearOpen ? undefined : () => setClearOpen(true)} />
		<form className="log-analyzer-search" aria-label="日志搜索" onSubmit={runSearch}>
			<Select<Scope>
				aria-label="搜索范围"
				value={scope}
				onChange={setScope}
				options={scopeOptions}
			/>
			<div className="log-analyzer-query">
				<Input ref={searchInput} aria-label="搜索日志" placeholder="输入搜索内容" variant="borderless"
					value={query.text} onChange={event => setQuery({...query, text: event.target.value})} />
				<Tooltip title="区分大小写">
					<Button type={query.caseSensitive ? "primary" : "text"} size="small" htmlType="button"
						aria-label="区分大小写" aria-pressed={query.caseSensitive}
						onClick={() => setQuery({...query, caseSensitive: !query.caseSensitive})}>Aa</Button>
				</Tooltip>
				<Tooltip title="使用正则表达式">
					<Button type={query.regex ? "primary" : "text"} size="small" htmlType="button"
						aria-label="使用正则表达式" aria-pressed={query.regex}
						onClick={() => setQuery({...query, regex: !query.regex})}>.*</Button>
				</Tooltip>
			</div>
			<Button type="primary" htmlType="submit" icon={<SearchOutlined />}
				disabled={!worker || !query.text || !!activity || clearOpen}>搜索</Button>
			{activity?.kind === "search" && <Button icon={<StopOutlined />} onClick={stop}>停止</Button>}
		</form>
		<form className="log-analyzer-search log-analyzer-time" aria-label="时间定位" onSubmit={locateTime}>
			<Select<Scope> aria-label="时间定位范围" value={timeScope} options={scopeOptions}
				disabled={activity?.kind === "locate"}
				onChange={value => {setTimeScope(value); clearTime();}} />
			<Input aria-label="日期或时间" placeholder="定位时间，例 2026-11-23 18:05" value={timeText}
				title="支持 yyyy-MM-dd 或 yyyy/MM/dd，可附加 HH:mm"
				disabled={activity?.kind === "locate"}
				onChange={event => {setTimeText(event.target.value); clearTime();}} />
			<label className="log-analyzer-time-range" title={dateOnly ? "只输入日期时搜索当天" : "输入具体时间时，搜索该时间前后的指定分钟数"}>
				<span>时间范围</span>
				<InputNumber aria-label="时间范围（分钟）" min={0} precision={0} value={timeRangeMinutes}
					disabled={dateOnly || activity?.kind === "locate"}
					onChange={value => {setTimeRangeMinutes(value); clearTime();}} />
				<span>分钟</span>
			</label>
			<Button htmlType="submit" icon={<ClockCircleOutlined />}
				disabled={!worker || !timeText.trim() || missingTimeRange || !!activity || clearOpen}>定位</Button>
			{activity?.kind === "locate" && <Button icon={<StopOutlined />} onClick={stop}>停止</Button>}
			{visibleTime?.length ? <Popover title="时间定位结果" content={timeContent} trigger="click"
				open={active && timeOpen} onOpenChange={setTimeOpen} placement="bottomRight">
				<Button>{visibleTime.length} 个候选</Button>
			</Popover> : visibleTime && <small>范围内没有匹配的日志</small>}
		</form>
		{activity && <div className="log-analyzer-progress" role="status">
			<progress max={100} value={activity.percent} />
			<span>{activity.kind === "search" ? "搜索日志" : "定位时间"} {activity.percent}%</span>
		</div>}
		{actionError && <Alert title={actionError} type="error" showIcon />}
		<div className="log-analyzer-layout">
			<aside className="log-analyzer-sidebar">
				<div className="log-analyzer-tabs" aria-label="浏览日志">
					<Button type={tab === "files" ? "primary" : "text"} size="small"
						onClick={() => setTab("files")}>文件 ({source.entries.length})</Button>
					<Button type={tab === "results" ? "primary" : "text"} size="small" disabled={!search}
						onClick={() => setTab("results")}>结果{search ? ` (${numberFormat.format(search.total)})` : ""}</Button>
				</div>
				{tab === "results" && search && <div className="log-analyzer-summary" title={search.query.text}>
					<span>{search.query.text}</span>
					{search.cachedFiles > 0 && <small>磁盘缓存 {search.cachedFiles}/{search.files.length} 文件</small>}
				</div>}
				<div className="log-analyzer-sidebar-scroll" key={tab === "results" ? resultPage : "files"}>
					{tab === "files" ? source.entries.map((entry, id) => (
						<button key={entry.path} className="log-analyzer-item" aria-current={target.fileId === id}
							title={entry.path} onClick={() => selectFile(id)}>
							<strong><FileTextOutlined /> {entry.path}</strong>
							<small>{formatSize(entry.file.size)}</small>
						</button>
					)) : resultError ? <Alert type="error" title={resultError} />
						: !visibleRows ? <Spin className="log-analyzer-wait" />
							: visibleRows.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配行" />
								: visibleRows.map(row => <button key={`${row.fileId}:${row.number}`} className="log-analyzer-item"
									aria-current={target.fileId === row.fileId && target.line === row.number}
									onClick={() => jump(row.fileId, row.number)}>
									<strong title={source.entries[row.fileId].path}>{source.entries[row.fileId].path}</strong>
									<small>第 {numberFormat.format(row.number)} 行</small>
									<code className="log-analyzer-excerpt"><HighlightedLine line={row} /></code>
								</button>)}
				</div>
				{tab === "results" && search && search.total > RESULT_PAGE_SIZE && <Pagination
					className="log-analyzer-result-pagination" size="small" simple current={resultPage}
					locale={paginationLocale} pageSize={RESULT_PAGE_SIZE} total={search.total} onChange={setResultPage} />}
			</aside>
			<section className="log-analyzer-preview" aria-label="日志预览">
				<div className="log-analyzer-preview-toolbar">
					<strong title={file.path}>{file.path}</strong>
				</div>
				<div className="log-analyzer-viewport" ref={viewport} aria-busy={!currentPreview && !previewError}>
					{previewError ? <Alert type="error" showIcon title={previewError} />
						: !currentPreview ? <Spin className="log-analyzer-wait" tip="正在读取日志" size="large"><div /></Spin>
							: !currentPreview.totalLines ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="文件为空" />
								: <div className="log-analyzer-lines">{currentPreview.lines.map(line => (
									<div key={line.number} className="log-analyzer-line" data-line={line.number}
										data-selected={line.number === target.line}>
										<span aria-hidden>{line.number}</span>
										<code><HighlightedLine line={line} /></code>
									</div>
								))}</div>}
				</div>
				<div className="log-analyzer-footer">
					{stats && <span>第 {stats.totalPages ? numberFormat.format(target.page) : 0} / {numberFormat.format(stats.totalPages)} 页
						<small>{numberFormat.format(stats.totalLines)} 行 · 每页 {LOG_PAGE_SIZE} 行</small>
					</span>}
					{stats && stats.totalPages > 0 && <Pagination size="small" current={target.page}
						pageSize={LOG_PAGE_SIZE} total={stats.totalLines} showSizeChanger={false} showQuickJumper
						locale={paginationLocale} showLessItems responsive onChange={page => setTarget({fileId: target.fileId, page})} />}
				</div>
			</section>
		</div>
		<Modal title="清除搜索缓存" open={clearOpen} okText="清除" cancelText="取消"
			okButtonProps={{danger: true}} cancelButtonProps={{disabled: clearing}}
			confirmLoading={clearing} closable={!clearing} keyboard={!clearing} mask={{closable: !clearing}}
			onOk={() => void clearSearchCache()} onCancel={() => {if (!clearing) setClearOpen(false);}}>
			<p>清除「{source.directory.name}」下 <code>.cache/log-search-cache</code> 中的搜索缓存并重新读取日志。</p>
		</Modal>
	</>;
}

export default function LogAnalyzerPage() {
	const [session, setSession] = useState<{source: LogSource; id: number}>();
	const [fileHandle, setFileHandle] = useState<FileSystemFileHandle>();
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const supported = !!(logFilePickers.showDirectoryPicker && logFilePickers.showOpenFilePicker);

	async function open(choose: () => Promise<LogSource>) {
		setLoading(true);
		setError("");
		try {
			const source = await choose();
			setSession(previous => ({source, id: (previous?.id ?? 0) + 1}));
			setFileHandle(undefined);
		} catch (error) {
			if (!isCanceled(error)) setError(errorMessage(error));
		} finally {
			setLoading(false);
		}
	}

	async function chooseFile() {
		setLoading(true);
		setError("");
		try {
			setFileHandle(await pickLogFile());
		} catch (error) {
			if (!isCanceled(error)) setError(errorMessage(error));
		} finally {
			setLoading(false);
		}
	}

	const header: LogHeaderState = {
		openButtons: <>
			<Button icon={<FileTextOutlined />} disabled={!supported || loading || !!fileHandle}
				onClick={() => void chooseFile()}>打开文件</Button>
			<Button icon={<FolderOpenOutlined />} disabled={!supported || loading || !!fileHandle}
				onClick={() => void open(openLogDirectory)}>打开文件夹</Button>
		</>,
		loading: loading && !fileHandle,
		error: fileHandle ? "" : error,
		supported,
	};

	return (
		<div className="log-analyzer-page">
			{session ? <LogWorkspace key={session.id} initialSource={session.source} header={header} /> : <>
				<LogHeader {...header} />
				<div className="log-analyzer-empty">
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="打开 .txt、.log 文件或日志文件夹" />
				</div>
			</>}
			<Modal title="授权日志所在文件夹" open={!!fileHandle}
				okText="选择所在文件夹" cancelText="取消" confirmLoading={loading}
				onOk={() => {if (fileHandle) void open(() => openLogFile(fileHandle));}}
				onCancel={() => {setFileHandle(undefined); setError("");}}>
				<p>请选择 {fileHandle?.name} 直接所在的文件夹，以便将搜索结果保存到 <code>.cache/log-search-cache</code>。</p>
				{error && <Alert title={error} type="error" showIcon />}
			</Modal>
		</div>
	);
}
