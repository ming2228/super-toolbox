import {useEffect, useMemo, useRef, useState} from "react";
import {CaretRightOutlined, ReloadOutlined} from "@ant-design/icons";
import {Alert, Button, Empty, Flex, Select, Splitter, Tag} from "antd";
import type {SQLNamespace} from "@codemirror/lang-sql";
import type {DatabaseQueryResult, MysqlProfile} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import SqlEditor from "./quickSql/SqlEditor.tsx";
import DatabaseConsoleResults from "./DatabaseConsoleResults.tsx";

export default function DatabaseQueryConsole({profile, session, initialDatabase, initialSql, onPending}: {
	profile: MysqlProfile; session: string; initialDatabase?: string; initialSql?: string; onPending: (pending: boolean) => void;
}) {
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
	const mode = profile.settings?.switchSchema ?? "auto";
	const visibleDatabases = profile.settings?.databases;
	const databaseOptions = visibleDatabases ? databases.filter((name) => visibleDatabases.includes(name)) : databases;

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

	const run = async (text = sql) => {
		if (!text.trim() || activeRequest.current) return;
		activeRequest.current = true;
		setBusy(true);
		setError("");
		setResult(undefined);
		try {
			const response = await manager.query(profile.id, session, text, mode === "disabled" ? undefined : database);
			if (response.success) {
				setResult(response.result);
				setPending(response.result.pendingTransaction);
				onPending(response.result.pendingTransaction);
			} else {
				setError(response.message);
				if (profile.settings?.transaction === "manual" && response.code !== 403 && response.code !== 408) {
					setPending(true);
					onPending(true);
				}
			}
		} finally {
			activeRequest.current = false;
			setBusy(false);
		}
	};

	const finish = async (action: "commit" | "rollback") => {
		setBusy(true);
		try {
			const response = await manager.session(profile.id, session, action);
			if (!response.success) setError(response.message);
			else {
				setError("");
				setPending(false);
				onPending(false);
			}
		} finally {
			setBusy(false);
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
					onChange={setDatabase} />
			</Flex>
		</Flex>
		<Splitter layout="vertical" className="database-console-splitter">
			<Splitter.Panel defaultSize="43%" min={100}>
				<SqlEditor dialect="mysql" schema={editorSchema} value={sql} onChange={setSql}
					completionSchema={namespace} defaultSchema={database} onExecute={run} />
			</Splitter.Panel>
			<Splitter.Panel min={100}>
				<div className="database-console-result">
					{error && <Alert type="error" showIcon title={error} />}
					{result ? <DatabaseConsoleResults key={result.batchId} result={result} connectionId={profile.id} session={session} />
						: !error && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={busy ? "正在执行查询…" : "查询结果"} />}
				</div>
			</Splitter.Panel>
		</Splitter>
	</div>;
}
