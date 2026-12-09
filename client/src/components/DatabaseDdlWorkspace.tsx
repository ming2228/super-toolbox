import {useState} from "react";
import {ReloadOutlined} from "@ant-design/icons";
import {Alert, Button, Flex, Tag, Typography} from "antd";
import type {DatabaseDdlDefinition} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import DatabaseDdlCode from "./DatabaseDdlCode.tsx";

export default function DatabaseDdlWorkspace({connectionName, definition, sourceSession, sourceClosed}: {
	connectionName: string; definition: DatabaseDdlDefinition; sourceSession?: string; sourceClosed: boolean;
}) {
	const [loading, setLoading] = useState(false);
	const [refresh, setRefresh] = useState<{initial: DatabaseDdlDefinition; sql?: string; error?: string}>();
	const current = refresh?.initial === definition ? refresh : undefined;
	const {kind, target} = definition;
	const reload = async () => {
		setLoading(true);
		try {
			const response = await manager.ddlDefinition(target, sourceSession);
			setRefresh(response.success ? {initial: definition, sql: response.result.sql} : {initial: definition, error: response.message});
		} finally {
			setLoading(false);
		}
	};
	const error = sourceClosed ? "来源查询会话已关闭，无法再读取临时表" : current?.error;
	return <section className="database-ddl-workspace" aria-label="DDL 定义">
		<div className="database-table-heading">
			<Typography.Text type="secondary">{connectionName} / {target.database}</Typography.Text>
			<Flex align="center" gap={8}>
				<strong>{target.table}</strong>
				<Tag>{kind === "temporary" ? "临时表" : kind === "view" ? "视图" : "表"}</Tag>
				<Button size="small" icon={<ReloadOutlined />} title="刷新 DDL" aria-label="刷新 DDL" disabled={sourceClosed}
					loading={loading} onClick={() => void reload()} />
			</Flex>
		</div>
		{error ? <Alert showIcon type="error" title={error} />
			: <DatabaseDdlCode className="database-ddl-definition" value={current?.sql ?? definition.sql} />}
	</section>;
}
