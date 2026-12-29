import {browserParsing, diagnoseSql} from "../parsing/dispatch.ts";
import {createRemoteHover, remoteDdlReference} from "./quickSql/remoteHover.ts";
import {useParserWarmup} from "../http/useParserWarmup.ts";
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {CaretRightOutlined, ReloadOutlined, StopOutlined} from "@ant-design/icons";
import {Alert, App, Button, Empty, Flex, Popconfirm, Select, Splitter, Tag} from "antd";
import {reviewQuery} from "./databaseQueryRisk.ts";
import {confirmQueryRisk} from "./DatabaseQueryRiskPrompt.tsx";
import {mysqlCompletionSource} from "./quickSql/mysqlCompletion.ts";
import type {DatabaseAutomaticQueryPage, DatabaseConsole, DatabaseConsoleDraft, DatabaseDdlDefinition, DatabaseQueryRefresh, DatabaseQueryResult, DatabaseSqlDiagnostic,
	DatabaseStatementProgress, MysqlProfile} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import {isDesktopApp, serviceSocketUrl} from "../http/apiBase.ts";
import {queryId, QueryMonitor, saveQueryRun, takeQueryRun, trackDesktopRun, type QueryRun, type QueryStart, type QueryView} from "../utils/databaseQueryRun.ts";
import {formatSql} from "../utils/sqlFormat.ts";
import SqlEditor, {type SqlEditorHandle} from "./quickSql/SqlEditor.tsx";
import type {SqlEditorAnnotations} from "./quickSql/SqlEditorAnnotations.ts";
import DatabaseConsoleResults from "./DatabaseConsoleResults.tsx";
import {restoredResult} from "./databasePreview.ts";
import {ddlMessage, renderDatabaseSqlHover} from "./databaseSqlHover.ts";

type ActiveQuery = {run: QueryRun; detach: (reason?: "close" | "finished") => void; stop: () => Promise<void>};
const queries = new Map<string, ActiveQuery>();

export function closeConsoleSession(id: string, session: string) {
	const active = queries.get(session);
	if (active) active.detach("close");
	else void manager.session(id, session, "close");
}

export default function DatabaseQueryConsole({profile, session, console, resume, initialDatabase, initialSql, onPending, onDraftChange, draftError, onRetryDraft, onDdl}: {
	console: DatabaseConsole; resume?: QueryRun;
	profile: MysqlProfile; session: string; initialDatabase?: string; initialSql?: string; onPending: (pending: boolean) => void;
	onDraftChange: (draft: DatabaseConsoleDraft) => void; draftError?: string; onRetryDraft: () => void;
	onDdl: (definition: DatabaseDdlDefinition) => void;
}) {
	const {message, notification, modal} = App.useApp();
	useParserWarmup("mysql");
	const [database, setDatabase] = useState(initialDatabase);
	const [databases, setDatabases] = useState<string[]>([]);
	const [sql, setSql] = useState(initialSql ?? "");
	const [result, setResult] = useState<DatabaseQueryResult>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [pending, setPending] = useState(false);
	const [metadataVersion, setMetadataVersion] = useState(0);
	const [diagnostics, setDiagnostics] = useState<{source: string; issues: DatabaseSqlDiagnostic[]}>();
	const [execution, setExecution] = useState<{source: string; from: number; progress: DatabaseStatementProgress}>();
	const editorRef = useRef<SqlEditorHandle>(null);
	const [watch, setWatch] = useState<QueryView>();
	const [stopped, setStopped] = useState(false);
	const activeRequest = useRef(false);
	const checking = useRef<AbortController | null>(null);
	const queryStarted = useRef(false);
	const reportedDisconnection = useRef(false);
	const ddlRequest = useRef(0);
	const mode = profile.settings?.switchSchema ?? "auto";
	const visibleDatabases = profile.settings?.databases;
	const databaseOptions = visibleDatabases ? databases.filter((name) => visibleDatabases.includes(name)) : databases;
	const annotations = useMemo<SqlEditorAnnotations>(() => {
		const progress = execution?.progress;
		return {
			diagnostics: diagnostics?.source === sql ? diagnostics.issues : [],
			statement: execution?.source === sql && progress && progress.status !== "done"
				? {from: execution.from + progress.from, status: progress.status, message: progress.message} : undefined
		};
	}, [diagnostics, execution, sql]);
	const lookupHover = useMemo(() => browserParsing() ? createRemoteHover(manager) : manager.sqlHover,
		[profile.id, profile.updateAt, profile.settings, metadataVersion, database, mode, session]);
	const loadSqlHover = useCallback(async (sql: string, position: number, signal: AbortSignal) => {
		const response = await lookupHover(profile.id, {sql, position,
			database: mode === "disabled" ? undefined : database, session: queryStarted.current || activeRequest.current ? session : undefined}, signal);
		if (signal.aborted) return null;
		if (!response.success) {
			return {from: position, to: position + 1, render: () => renderDatabaseSqlHover({
				from: position, to: position + 1, kind: "unavailable", message: ddlMessage(response.message)
			}, profile.name)};
		}
		if (!response.result) return null;
		const hover = response.result;
		return {from: hover.from, to: hover.to, render: () => renderDatabaseSqlHover(hover, profile.name)};
	}, [profile.id, profile.name, mode, database, session, lookupHover]);

	useEffect(() => {
		if (!sql.trim() || sql.length > 300_000) return;
		const controller = new AbortController();
		const timer = setTimeout(async () => {
			if (browserParsing()) {
				try {
					const issues = await diagnoseSql(sql, controller.signal);
					if (!controller.signal.aborted) setDiagnostics({source: sql, issues});
				} catch {
					if (!controller.signal.aborted) void message.warning({key: "sql-parser", content: "本地 SQL 诊断暂不可用"});
				}
				return;
			}
			const response = await manager.queryDiagnostics(sql, controller.signal);
			if (response.success && !controller.signal.aborted) setDiagnostics({source: sql, issues: response.result});
		}, browserParsing() ? 120 : 180);
		return () => {clearTimeout(timer); controller.abort();};
	}, [sql, message]);

	useEffect(() => {
		let valid = true;
		void manager.databases(profile.id).then((response) => {
			if (valid && response.success) setDatabases(response.result.databases);
		});
		return () => {valid = false;};
	}, [profile.id, profile.updateAt, metadataVersion]);

	const completionSource = useMemo(() => mysqlCompletionSource({
		database: database ?? "",
		databases,
		load: async name => {
			const response = await manager.completion(profile.id, name || undefined);
			if (!response.success) throw new Error(response.message);
			return response.result;
		},
	}),
	// Rebuild the metadata cache after reconnecting or manually refreshing the schema.
	[profile.id, profile.updateAt, database, databases, metadataVersion]);

	const updateBusy = (value: boolean) => {
		activeRequest.current = value;
		setBusy(value);
	};
	const updatePending = (value: boolean) => {
		setPending(value);
		onPending(value);
	};

	const follow = async <T,>(task: QueryRun, source: string, start?: QueryStart) => {
		if (queries.has(session)) return;
		ddlRequest.current++;
		updateBusy(true);
		setError("");
		setStopped(false);
		setExecution(undefined);
		setWatch({stopping: !!task.stopping, reconnecting: !start, phase: start ? "submitting" : undefined});
		const release = isDesktopApp() ? trackDesktopRun(console, task) : undefined;
		const monitor = new QueryMonitor<T>(
			(action, attach, signal, timeout) => manager.queryControl<T>(profile.id, session, task.runId, action, attach, signal, timeout),
			() => new WebSocket(serviceSocketUrl("/databaseManager/query-watch")),
			view => {
				task.stopping = view.stopping;
				setWatch(view);
				if (view.progress && task.kind === "query") setExecution({source, from: task.from, progress: view.progress});
			},
			error => void message.error("停止查询失败：" + error)
		);
		const active: ActiveQuery = {
			run: task, stop: () => monitor.stop(),
			detach: reason => {
				queries.delete(session);
				release?.(reason === undefined);
				monitor.detach(reason === "close");
			}
		};
		queries.set(session, active);
		if (task.stopping) void monitor.stop();
		try {
			const status = await monitor.follow(start, task.runId);
			if (!status) return;
			setStopped(!!status.stopped);
			if (task.kind === "query") {
				setExecution(status.progress ? {source, from: task.from, progress: status.progress} : undefined);
			}
			if (status.error && !status.stopped) setError(status.error);
			if (status.state === "missing") updatePending(false);
			else if (!status.result && profile.settings?.transaction === "manual" && !status.stopped) updatePending(true);
			return status.result;
		} finally {
			if (queries.get(session) === active) {
				active.detach("finished");
				setWatch(undefined);
				updateBusy(false);
			}
		}
	};

	const execute = async (task: QueryRun, source: string, start?: QueryStart) => {
		let data: DatabaseQueryResult | undefined;
		if (task.kind === "query") {
			data = await follow<DatabaseQueryResult>(task, source, start);
			if (data?.statementProgress) setExecution({source, from: task.from, progress: data.statementProgress});
		} else {
			// A reload loses the original batch. Show only the returned page without inventing replay or edit tokens.
			const page = await follow<DatabaseAutomaticQueryPage | DatabaseQueryRefresh>(task, source);
			if (!page) return;
			data = {batchId: task.runId, elapsedMs: "elapsedMs" in page ? page.elapsedMs : 0,
				pendingTransaction: page.pendingTransaction, readOnly: true,
				results: [restoredResult(task.statement, task.page, page)]};
		}
		if (!data) return;
		queryStarted.current = true;
		reportedDisconnection.current = false;
		setResult(data);
		updatePending(data.pendingTransaction);
	};

	useEffect(() => {
		if (resume) void execute(resume, initialSql ?? "");
		const hide = () => {
			const active = queries.get(session);
			if (active) {
				if (!isDesktopApp()) saveQueryRun(console, active.run);
				active.detach();
			}
		};
		const show = (event: PageTransitionEvent) => {
			if (isDesktopApp() || !event.persisted || queries.has(session)) return;
			const task = takeQueryRun(console);
			if (task?.session === session) void execute(task, initialSql ?? "");
		};
		window.addEventListener("pageshow", show);
		window.addEventListener("pagehide", hide);
		return () => {
			window.removeEventListener("pageshow", show);
			window.removeEventListener("pagehide", hide);
			queries.get(session)?.detach();
		};
	}, [session]);

	const cancelCheck = () => {
		if (!checking.current) return;
		checking.current.abort();
		checking.current = null;
		updateBusy(false);
	};
	useLayoutEffect(() => {
		window.addEventListener("pagehide", cancelCheck);
		return () => {
			window.removeEventListener("pagehide", cancelCheck);
			cancelCheck();
		};
	}, [session, profile.id, profile.updateAt, database, mode]);

	const run = async (text: string, from: number, source: string) => {
		if (!text.trim() || activeRequest.current) return;
		const currentDatabase = mode === "disabled" ? undefined : database;
		const controller = new AbortController();
		const {signal} = controller;
		checking.current = controller;
		updateBusy(true);
		let approval;
		try {
			const response = await manager.queryPreflight(profile.id, session, text, currentDatabase, signal);
			if (signal.aborted) return;
			if (!response.success) throw new Error(response.message);
			const check = response.result;
			const {empty, skip, prompt} = reviewQuery(check);
			if (empty.length) void message.info(skip ? "预计匹配 0 行，未执行 SQL" : `第 ${empty.join("、")} 条语句预计匹配 0 行`);
			if (skip) return;
			const confirmations = prompt ? await confirmQueryRisk(modal, check, profile.name, currentDatabase, signal) : [];
			if (signal.aborted || !confirmations) return;
			approval = {riskTicket: check.ticket, confirmations};
		} catch (error) {
			if (!signal.aborted) void message.error("SQL 风险检查失败，已取消执行" + (error instanceof Error ? "：" + error.message : ""));
			return;
		} finally {
			if (checking.current === controller) {
				checking.current = null;
				updateBusy(false);
			}
		}
		setResult(undefined);
		await execute({session, runId: queryId(), kind: "query", from}, source,
			runId => manager.query(profile.id, session, text, currentDatabase, runId, approval));
	};

	const openTableReference = async (text: string, position: number) => {
		const version = ++ddlRequest.current;
		const input = {
			sql: text, position, database: mode === "disabled" ? undefined : database,
			session: queryStarted.current || activeRequest.current ? session : undefined,
		};
		const response = browserParsing() ? await remoteDdlReference(manager, profile.id, input)
			: await manager.ddlReference(profile.id, input);
		if (version !== ddlRequest.current) return;
		if (response.success) {
			const {definition, sessionDisconnected, unavailable} = response.result;
			if (sessionDisconnected && queryStarted.current && !reportedDisconnection.current) {
				reportedDisconnection.current = true;
				updatePending(false);
				void message.warning(pending ? "查询会话已断开，未提交的事务已回滚" : "查询会话已断开");
			}
			if (definition) onDdl(definition);
			if (unavailable) notification.warning({key: `ddl-reference-${session}`, title: unavailable});
		} else notification.error({key: `ddl-reference-${session}`, title: ddlMessage(response.message)});
	};

	const finish = async (action: "commit" | "rollback") => {
		if (activeRequest.current) return;
		ddlRequest.current++;
		updateBusy(true);
		try {
			const response = await manager.session(profile.id, session, action);
			if (!response.success) setError(response.message);
			else {
				setError("");
				updatePending(false);
			}
		} finally {
			updateBusy(false);
		}
	};

	const activeQuery = watch && queries.get(session);
	const countIndex = activeQuery && activeQuery.run.kind !== "query" ? activeQuery.run.countIndex : undefined;
	return <div className="database-query-console">
		<Flex className="database-console-toolbar" justify="space-between" gap={8} align="center" wrap>
			<Flex gap={6} align="center" wrap>
				<Button type="primary" size="small" icon={<CaretRightOutlined />} disabled={!sql.trim()} loading={busy}
					onClick={() => editorRef.current?.execute()}>执行</Button>
				{watch && activeQuery && countIndex === undefined && <Popconfirm key={activeQuery.run.runId} placement="bottomLeft"
					title="确定停止当前查询吗？" description="已完成的查询结果将保留，剩余语句不再执行。"
					okText="确认停止" cancelText="取消" okButtonProps={{danger: true}} disabled={watch.stopping}
					onConfirm={() => { if (queries.get(session) === activeQuery) void activeQuery.stop(); }}>
					<Button danger size="small" icon={<StopOutlined />} loading={watch.stopping}>
						{watch.stopping ? "正在停止查询" : "停止"}
					</Button>
				</Popconfirm>}
				{watch?.reconnecting && <Tag color="warning" title={watch.retained ? "服务端保留查询，正在重新获取状态" :
					"连接中断超过 30 秒，服务端将自动停止查询"}>正在恢复查询连接</Tag>}
				{watch?.phase && !watch.stopping && !watch.reconnecting && <Tag color="processing">
					{{submitting: "正在提交查询", confirming: "正在确认查询状态", connecting: "正在连接数据库", executing: "正在执行 SQL"}[watch.phase]}
				</Tag>}
				{stopped && <Tag>已停止执行</Tag>}
				{execution?.progress.elapsedMs !== undefined && <span className="database-statement-time" aria-label="语句执行耗时"
					title={`第 ${execution.progress.statement} 条语句`}>{(execution.progress.elapsedMs / 1000).toFixed(1)} 秒</span>}
				{(profile.settings?.transaction === "manual" || pending) && <>
					<Button size="small" disabled={!pending || busy} onClick={() => void finish("commit")}>提交</Button>
					<Button size="small" disabled={!pending || busy} onClick={() => void finish("rollback")}>回滚</Button>
				</>}
				{profile.settings?.readOnly && <Tag>只读</Tag>}
			</Flex>
			<Flex gap={6} align="center">
				<Button size="small" icon={<ReloadOutlined />} title="刷新 SQL 补全" aria-label="刷新 SQL 补全"
					onClick={() => setMetadataVersion((value) => value + 1)} />
				<Select size="small" showSearch style={{minWidth: 160}} aria-label="默认架构" placeholder="默认架构"
					disabled={mode === "disabled" || busy} value={mode === "disabled" ? undefined : database}
					options={databaseOptions.map((name) => ({value: name, label: name}))}
					onChange={(value) => {
						setDatabase(value);
						onDraftChange({sql, database: value ?? null});
					}} />
			</Flex>
		</Flex>
		{draftError && <Alert type="error" showIcon title="SQL 草稿保存失败" description={draftError}
			action={<Button size="small" onClick={onRetryDraft}>重试保存</Button>} />}
		<Splitter layout="vertical" className="database-console-splitter">
			<Splitter.Panel defaultSize="43%" min={100}>
				<SqlEditor ref={editorRef} dialect="mysql" value={sql} annotations={annotations} onSelectionChange={cancelCheck} onChange={(value) => {
					cancelCheck();
					setSql(value);
					onDraftChange({sql: value, database: database ?? null});
				}}
					completionSource={completionSource} onExecute={run} executeDisabled={busy} middleButtonSelection
					onFormat={(text) => {
						try {
							return formatSql(text, "mysql");
						} catch (error) {
							void message.error(error instanceof Error ? error.message : "SQL 格式化失败");
							return undefined;
						}
					}}
					onTableReference={(text, position) => void openTableReference(text, position)} onHoverReference={loadSqlHover} />
			</Splitter.Panel>
			<Splitter.Panel min={100}>
				<div className="database-console-result">
					{error && <Alert type="error" showIcon title={error} />}
					{result ? <DatabaseConsoleResults key={result.batchId} result={result} connectionId={profile.id} connectionName={profile.name} session={session}
						busy={busy} onBusyChange={updateBusy} onPendingChange={updatePending}
						countTask={activeQuery && countIndex !== undefined ? {
							index: countIndex, id: activeQuery.run.runId, stopping: !!watch?.stopping,
							stop: () => {if (queries.get(session) === activeQuery) void activeQuery.stop();}
						} : undefined}
						onReplay={(kind, input, statement) => follow<typeof kind extends "page" ? DatabaseAutomaticQueryPage : DatabaseQueryRefresh>(
							{kind, session, statement, countIndex: input.countOnly ? input.index : undefined, page: input.page, runId: queryId()}, sql,
							runId => manager.replayQuery(profile.id, result.batchId, input, runId, kind))}
						onRefreshed={() => {reportedDisconnection.current = false;}} />
						: !error && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={busy ? "正在执行查询…" : "查询结果"} />}
				</div>
			</Splitter.Panel>
		</Splitter>
	</div>;
}
