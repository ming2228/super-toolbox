import {useEffect, useState} from "react";
import {Alert, App, Button, Checkbox, Flex, Select, Table, Typography} from "antd";
import {ReloadOutlined} from "@ant-design/icons";
import http from "../http/defaultInstance";
import type {Snapshot} from "../http/accounts";
import {shareRecipients} from "./accountOptions";

import type {Grant} from "../http/projectRunner";
import {toggleProject} from "./projectGrant";


type Audit = {at: number; actor: string; action: string; target: string};
type Data = {grant: Grant | null; events: Audit[]};
const actions: Record<string, string> = {
	grant: "调整授权", environment: "管理运行环境", start: "启动", startDebug: "调试启动", stop: "停止", restart: "重启", forceStop: "强制停止",
	compile: "编译", clean: "清除缓存", recompile: "重新编译", package: "构建", packageTest: "构建并测试",
	saveConfig: "保存配置", import: "导入配置", remove: "删除配置", hotSwap: "热替换",
};
const permissions = [{value: "query", label: "查询权限"}, {value: "full", label: "完整权限"}];

export default function ProjectPermissions({snapshot}: {snapshot: Snapshot}) {
	const {message} = App.useApp();
	const users = shareRecipients(snapshot);
	const [selected, setSelected] = useState("");
	const target = users.some(u => u.id === selected) ? selected : users[0]?.id ?? "";
	const [data, setData] = useState<Data>();
	const [draft, setDraft] = useState<Grant | null>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [refresh, setRefresh] = useState(0);

	useEffect(() => {
		let active = true;
		setBusy(true);
		setData(undefined);
		setError("");
		void http.post<Data>("/projectRunner/permissions", {target}).then(response => {
			if (!active) return;
			setBusy(false);
			if (!response.success) return setError(response.message);
			setData(response.result);
			setDraft(response.result.grant);
		});
		return () => {active = false;};
	}, [target, refresh, snapshot]);

	async function save() {
		if (!target || !data || busy) return;
		setBusy(true);
		const response = await http.post<Data>("/projectRunner/savePermissions", {target, grant: draft, previous: data.grant});
		setBusy(false);
		if (!response.success) return setError(response.message);
		setError("");
		setData(response.result);
		setDraft(response.result.grant);
		void message.success("项目授权已保存");
	}

	return <Flex vertical gap={12}>
		<Alert type="warning" showIcon title="授权覆盖所有信任项目。查询权限可查看配置、日志、源码和调试现场，也可查看和下载 JDK 与 Maven。完整权限还可管理和删除工具、选择启动环境、修改配置、执行代码和控制共享实例。仅本机 root 可修改下载目录。MCP 密钥可在其权限范围内访问授权项目，请仅授权给可信账号。" />
		<Flex wrap gap={8} align="center">
			<Select aria-label="选择授权账号" style={{width: 240}} showSearch optionFilterProp="label" placeholder="暂无可授权下级"
				disabled={busy} value={target || undefined} onChange={setSelected} options={users.map(u => ({label: u.username, value: u.id}))} />
			<Button loading={busy} icon={<ReloadOutlined />} onClick={() => setRefresh(v => v + 1)}>刷新</Button>
			<Button type="primary" disabled={!target || !data || busy || draft === data.grant} onClick={save}>保存授权</Button>
		</Flex>
		{error && <Alert type="error" title={error} />}
		<Flex gap={12} align="center">
			<Checkbox checked={!!draft} disabled={!target || !data || busy}
				onChange={e => setDraft(toggleProject(e.target.checked))}>项目运行</Checkbox>
			<Select<Grant> aria-label="项目运行权限等级" style={{width: 140}} options={permissions}
				value={draft ?? "query"} disabled={!target || !data || busy || !draft} onChange={setDraft} />
		</Flex>
		<Typography.Text strong>最近 100 条项目操作记录</Typography.Text>
		<Table<Audit> size="small" rowKey={(_, i) => String(i)} dataSource={data?.events ?? []} columns={[
			{title: "时间", render: (_, e) => new Date(e.at * 1000).toLocaleString()},
			{title: "操作人", dataIndex: "actor"},
			{title: "操作", render: (_, e) => actions[e.action.slice(7)] ?? e.action},
			{title: "对象", render: (_, e) => snapshot.users.find(u => u.id === e.target)?.username ?? e.target},
		]} />
	</Flex>;
}
