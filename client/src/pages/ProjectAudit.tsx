import {useEffect, useState} from "react";
import {Alert, Button, Flex, Table, Typography} from "antd";
import {ReloadOutlined} from "@ant-design/icons";
import http from "../http/defaultInstance";
import type {Snapshot} from "../http/accounts";

type Audit = {at: number; actor: string; action: string; target: string};
type Data = {events: Audit[]};
const actions: Record<string, string> = {
	grant: "调整授权", environment: "管理运行环境", start: "启动", startDebug: "调试启动", stop: "停止", restart: "重启", forceStop: "强制停止",
	compile: "编译", clean: "清除缓存", recompile: "重新编译", package: "构建", packageTest: "构建并测试",
	saveConfig: "保存配置", import: "导入配置", remove: "删除配置", hotSwap: "热替换",
};
export default function ProjectAudit({snapshot}: {snapshot: Snapshot}) {
	const [data, setData] = useState<Data>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [refresh, setRefresh] = useState(0);

	useEffect(() => {
		let active = true;
		setBusy(true);
		setData(undefined);
		setError("");
		void http.post<Data>("/projectRunner/permissions", {target: ""}).then(response => {
			if (!active) return;
			setBusy(false);
			if (!response.success) return setError(response.message);
			setData(response.result);
		});
		return () => {active = false;};
	}, [refresh, snapshot]);

	return <Flex vertical gap={12}>
		<Flex wrap gap={8} align="center">
			<Typography.Text strong>最近 100 条项目操作记录</Typography.Text>
			<Button loading={busy} icon={<ReloadOutlined />} onClick={() => setRefresh(v => v + 1)}>刷新</Button>
		</Flex>
		{error && <Alert type="error" title={error} />}
		<Table<Audit> size="small" rowKey={(_, i) => String(i)} dataSource={data?.events ?? []} columns={[
			{title: "时间", render: (_, e) => new Date(e.at * 1000).toLocaleString()},
			{title: "操作人", dataIndex: "actor"},
			{title: "操作", render: (_, e) => actions[e.action.slice(7)] ?? e.action},
			{title: "对象", render: (_, e) => snapshot.users.find(u => u.id === e.target)?.username ?? e.target},
		]} />
	</Flex>;
}
