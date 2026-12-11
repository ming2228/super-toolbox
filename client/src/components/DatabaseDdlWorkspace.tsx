import {useState} from "react";
import {ReloadOutlined} from "@ant-design/icons";
import {Alert, App, Button, Flex, Tag, Tooltip, Typography} from "antd";
import type {DatabaseDdlDefinition} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import DatabaseDdlCode from "./DatabaseDdlCode.tsx";
import {ddlMessage} from "./databaseSqlHover.ts";

export default function DatabaseDdlWorkspace({connectionName, definition, sourceSession, sourceClosed}: {
	connectionName: string; definition: DatabaseDdlDefinition; sourceSession?: string; sourceClosed: boolean;
}) {
	const {notification} = App.useApp();
	const [loading, setLoading] = useState(false);
	const [refresh, setRefresh] = useState<{initial: DatabaseDdlDefinition; definition: DatabaseDdlDefinition}>();
	const current = refresh?.initial === definition ? refresh : undefined;
	const {kind, target, sql} = current?.definition ?? definition;
	const reload = async () => {
		setLoading(true);
		try {
			const response = await manager.ddlDefinition(target, {session: sourceSession, sourceSession: definition.sourceSession, refresh: true});
			if (response.success) setRefresh({initial: definition, definition: response.result});
			else notification.warning({key: `ddl-refresh-${JSON.stringify(target)}`, title: ddlMessage(response.message)});
		} finally {
			setLoading(false);
		}
	};
	return <section className="database-ddl-workspace" aria-label="DDL 定义">
		<div className="database-table-heading">
			<Typography.Text type="secondary">{connectionName} / {target.database}</Typography.Text>
			<Flex align="center" gap={8}>
				<strong>{target.table}</strong>
				<Tag>{kind === "temporary" ? "临时表" : kind === "view" ? "视图" : "表"}</Tag>
				<Tooltip title="刷新 DDL">
					<Button size="small" icon={<ReloadOutlined />} aria-label="刷新 DDL" disabled={sourceClosed}
						loading={loading} onClick={() => void reload()} />
				</Tooltip>
			</Flex>
		</div>
		{sourceClosed ? <Alert showIcon type="error" title="来源查询会话已关闭，无法再读取临时表" />
			: <DatabaseDdlCode className="database-ddl-definition" value={sql} />}
	</section>;
}
