import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {CaretRightOutlined, ReloadOutlined} from "@ant-design/icons";
import {Alert, App, Button, Empty, Flex, Select, Splitter, Tag} from "antd";
import type {SQLNamespace} from "@codemirror/lang-sql";
import type {DatabaseConsoleDraft, DatabaseDdlDefinition, DatabaseQueryResult, DatabaseSqlDiagnostic,
	DatabaseStatementProgress, MysqlProfile} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import {formatSql} from "../utils/sqlFormat.ts";
import SqlEditor, {type SqlEditorHandle} from "./quickSql/SqlEditor.tsx";
import type {SqlEditorAnnotations} from "./quickSql/SqlEditorAnnotations.ts";
import DatabaseConsoleResults from "./DatabaseConsoleResults.tsx";
import {ddlMessage, renderDatabaseSqlHover} from "./databaseSqlHover.ts";

export default function DatabaseQueryConsole({profile, session, initialDatabase, initialSql, onPending, onDraftChange, draftError, onRetryDraft, onDdl}: {
	profile: MysqlProfile; session: string; initialDatabase?: string; initialSql?: string; onPending: (pending: boolean) => void;
	onDraftChange: (draft: DatabaseConsoleDraft) => void; draftError?: string; onRetryDraft: () => void;
	onDdl: (definition: DatabaseDdlDefinition) => void;
}) {
	const {message, notification} = App.useApp();
	const [database, setDatabase] = useState(initialDatabase);
	const [databases, setDatabases] = useState<string[]>([]);
	const [columns, setColumns] = useState<[string, string, string][]>([]);
	const [sql, setSql] = useState(initialSql ?? "");
	const [result, setResult] = useState<DatabaseQueryResult>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [pending, setPending] = useState(false);
	const [metadataVersion, setMetadataVersion] = useState(0);
	const [diagnostics, setDiagnostics] = useState<{source: string; issues: DatabaseSqlDiagnostic[]}>();
	const [execution, setExecution] = useState<{source: string; from: number; progress: DatabaseStatementProgress}>();
	const editorRef = useRef<SqlEditorHandle>(null);
	const progressRequest = useRef<AbortController | null>(null);
	const activeRequest = useRef(false);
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
	const loadSqlHover = useCallback(async (sql: string, position: number, signal: AbortSignal) => {
		const response = await manager.sqlHover(profile.id, {sql, position,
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
	}, [profile.id, profile.name, mode, database, session]);

	useEffect(() => {
		if (!sql.trim() || sql.length > 300_000) return;
		const controller = new AbortController();
		const timer = setTimeout(async () => {
			const response = await manager.queryDiagnostics(sql, controller.signal);
			if (response.success && !controller.signal.aborted) setDiagnostics({source: sql, issues: response.result});
		}, 400);
		return () => {clearTimeout(timer); controller.abort();};
	}, [sql]);

	useEffect(() => () => progressRequest.current?.abort(), []);

	useEffect(() => {
		let valid = true;
		void manager.databases(profile.id).then((response) => {
			if (valid && response.success) setDatabases(response.result.databases);
		});
		return () => {valid = false;};
	}, [profile.id, profile.updateAt, metadataVersion]);

	useEffect(() => {
		let valid = true;
		void manager.completion(profile.id, database).then((response) => {
			if (valid && response.success) setColumns(response.result);
		});
		return () => {valid = false;};
	}, [profile.id, profile.updateAt, database, metadataVersion]);

	const {namespace, editorSchema} = useMemo(() => {
		const catalogs = new Map<string, Map<string, string[]>>();
		for (const [catalog, table, column] of columns) {
			let tables = catalogs.get(catalog);
			if (!tables) catalogs.set(catalog, tables = new Map());
			let names = tables.get(table);
			if (!names) tables.set(table, names = []);
			names.push(column);
		}
		return {
			namespace: Object.fromEntries([...catalogs].map(([catalog, tables]) => [catalog, Object.fromEntries(tables)])) as SQLNamespace,
			editorSchema: {tables: [...(catalogs.get(database ?? "") ?? [])].map(([name, fields]) => ({name, columns: fields.map((field) => ({name: field}))}))}
		};
	}, [columns, database]);

	const updateBusy = (value: boolean) => {
		activeRequest.current = value;
		setBusy(value);
	};
	const updatePending = (value: boolean) => {
		setPending(value);
		onPending(value);
	};

	const run = async (text: string, from: number, source: string) => {
		if (!text.trim() || activeRequest.current) return;
		ddlRequest.current++;
		updateBusy(true);
		setError("");
		setResult(undefined);
		setExecution(undefined);
		const runId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
		const controller = new AbortController();
		progressRequest.current = controller;
		const poll = async () => {
			if (controller.signal.aborted) return;
			const response = await manager.queryProgress(profile.id, session, runId, controller.signal);
			if (controller.signal.aborted) return;
			if (response.success && response.result) setExecution({source, from, progress: response.result});
			timer = setTimeout(poll, 200);
		};
		let timer = setTimeout(poll, 100);
		try {
			const response = await manager.query(profile.id, session, text, mode === "disabled" ? undefined : database, runId);
			const progress = response.result?.statementProgress;
			setExecution(progress ? {source, from, progress} : undefined);
			if (response.success) {
				queryStarted.current = true;
				reportedDisconnection.current = false;
				setResult(response.result);
				updatePending(response.result.pendingTransaction);
			} else {
				setError(response.message);
				if (profile.settings?.transaction === "manual" && response.code !== 403 && response.code !== 408) {
					updatePending(true);
				}
			}
		} finally {
			controller.abort();
			clearTimeout(timer);
			progressRequest.current = null;
			updateBusy(false);
		}
	};

	const openTableReference = async (text: string, position: number) => {
		const version = ++ddlRequest.current;
		const response = await manager.ddlReference(profile.id, {
			sql: text, position, database: mode === "disabled" ? undefined : database,
			session: queryStarted.current || activeRequest.current ? session : undefined,
		});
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

	return <div className="database-query-console">
		<Flex className="database-console-toolbar" justify="space-between" gap={8} align="center" wrap>
			<Flex gap={6} align="center" wrap>
				<Button type="primary" size="small" icon={<CaretRightOutlined />} disabled={!sql.trim()} loading={busy}
					onClick={() => editorRef.current?.execute()}>执行</Button>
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
				<SqlEditor ref={editorRef} dialect="mysql" schema={editorSchema} value={sql} annotations={annotations} onChange={(value) => {
					setSql(value);
					onDraftChange({sql: value, database: database ?? null});
				}}
					completionSchema={namespace} defaultSchema={database} onExecute={run} executeDisabled={busy} middleButtonSelection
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
						onRefreshed={() => {reportedDisconnection.current = false;}} />
						: !error && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={busy ? "正在执行查询…" : "查询结果"} />}
				</div>
			</Splitter.Panel>
		</Splitter>
	</div>;
}
