import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {CaretRightOutlined, ReloadOutlined} from "@ant-design/icons";
import {Alert, App, Button, Empty, Flex, Select, Splitter, Tag} from "antd";
import type {SQLNamespace} from "@codemirror/lang-sql";
import type {DatabaseConsoleDraft, DatabaseDdlDefinition, DatabaseQueryResult, MysqlProfile} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import SqlEditor from "./quickSql/SqlEditor.tsx";
import DatabaseConsoleResults from "./DatabaseConsoleResults.tsx";
import {renderDatabaseSqlHover} from "./databaseSqlHover.ts";

export default function DatabaseQueryConsole({profile, session, initialDatabase, initialSql, onPending, onDraftChange, draftError, onRetryDraft, onDdl}: {
	profile: MysqlProfile; session: string; initialDatabase?: string; initialSql?: string; onPending: (pending: boolean) => void;
	onDraftChange: (draft: DatabaseConsoleDraft) => void; draftError?: string; onRetryDraft: () => void;
	onDdl: (definition: DatabaseDdlDefinition) => void;
}) {
	const {message} = App.useApp();
	const [database, setDatabase] = useState(initialDatabase);
	const [databases, setDatabases] = useState<string[]>([]);
	const [columns, setColumns] = useState<[string, string, string][]>([]);
	const [sql, setSql] = useState(initialSql ?? "");
	const [result, setResult] = useState<DatabaseQueryResult>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [pending, setPending] = useState(false);
	const [metadataVersion, setMetadataVersion] = useState(0);
	const activeRequest = useRef(false);
	const queryStarted = useRef(false);
	const reportedDisconnection = useRef(false);
	const ddlRequest = useRef(0);
	const mode = profile.settings?.switchSchema ?? "auto";
	const visibleDatabases = profile.settings?.databases;
	const databaseOptions = visibleDatabases ? databases.filter((name) => visibleDatabases.includes(name)) : databases;
	const loadSqlHover = useCallback(async (sql: string, position: number, signal: AbortSignal) => {
		if (activeRequest.current) return null;
		const response = await manager.sqlHover(profile.id, {sql, position,
			database: mode === "disabled" ? undefined : database, session: queryStarted.current ? session : undefined}, signal);
		if (!response.success || !response.result || activeRequest.current || signal.aborted) return null;
		const hover = response.result;
		return {from: hover.from, to: hover.to, render: () => renderDatabaseSqlHover(hover, profile.name)};
	}, [profile.id, profile.name, mode, database, session]);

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

	const run = async (text = sql) => {
		if (!text.trim() || activeRequest.current) return;
		ddlRequest.current++;
		updateBusy(true);
		setError("");
		setResult(undefined);
		try {
			const response = await manager.query(profile.id, session, text, mode === "disabled" ? undefined : database);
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
			updateBusy(false);
		}
	};

	const openTableReference = async (text: string, position: number) => {
		if (activeRequest.current) return;
		const version = ++ddlRequest.current;
		const response = await manager.ddlReference(profile.id, {
			sql: text, position, database: mode === "disabled" ? undefined : database,
			session: queryStarted.current ? session : undefined,
		});
		if (version !== ddlRequest.current) return;
		if (response.success) {
			const {definition, sessionDisconnected, unavailable} = response.result;
			if (sessionDisconnected && !reportedDisconnection.current) {
				reportedDisconnection.current = true;
				updatePending(false);
				void message.warning(pending ? "查询会话已断开，未提交的事务已回滚" : "查询会话已断开");
			}
			if (definition) onDdl(definition);
			if (unavailable) void message.error({key: `ddl-reference-${session}`, content: unavailable});
		} else void message.error(response.message);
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
					onClick={() => void run()}>执行</Button>
				{profile.settings?.transaction === "manual" && <>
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
				<SqlEditor dialect="mysql" schema={editorSchema} value={sql} onChange={(value) => {
					setSql(value);
					onDraftChange({sql: value, database: database ?? null});
				}}
					completionSchema={namespace} defaultSchema={database} onExecute={run}
					onTableReference={(text, position) => void openTableReference(text, position)} onHoverReference={busy ? undefined : loadSqlHover} />
			</Splitter.Panel>
			<Splitter.Panel min={100}>
				<div className="database-console-result">
					{error && <Alert type="error" showIcon title={error} />}
					{result ? <DatabaseConsoleResults key={result.batchId} result={result} connectionId={profile.id} session={session}
						busy={busy} onBusyChange={updateBusy} onPendingChange={updatePending}
						onRefreshed={() => {reportedDisconnection.current = false;}} />
						: !error && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={busy ? "正在执行查询…" : "查询结果"} />}
				</div>
			</Splitter.Panel>
		</Splitter>
	</div>;
}
