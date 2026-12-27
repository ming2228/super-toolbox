import {useEffect, useState} from "react";
import {Alert, App, Button, Checkbox, Flex, Form, Input, Modal, Popconfirm, Table, Tag, Typography, message} from "antd";
import {PlusOutlined, ReloadOutlined} from "@ant-design/icons";
import {apiUrl} from "../../http/apiBase.ts";
import http from "../../http/defaultInstance.ts";
import {AssignedRepositories, CredentialTest, HttpWarning, LegacyCredentials, testCredential, type Outcome} from "./CredentialTest.tsx";
import {accountStatus, httpsOrigin, matchesTarget, type GitAccount} from "./gitAccountsModel.ts";

const {Text} = Typography;
const endpoint = apiUrl("/git/credentials");
type Draft = {id?: string; origin: string; username: string; password: string; isDefault: boolean};

export function GitAccounts({busy, setBusy}: {
	busy: string; setBusy: (value: string) => void;
}) {
	const {modal} = App.useApp();
	const [accounts, setAccounts] = useState<GitAccount[]>();
	const [assigned, setAssigned] = useState<GitAccount>();
	const [test, setTest] = useState<GitAccount>();
	const [legacy, setLegacy] = useState(false);
	const [revision, setRevision] = useState(0);
	const [draft, changeDraft] = useState<Draft>();
	const [address, setAddress] = useState("");
	const [outcome, setOutcome] = useState<Outcome>();
	const setDraft = (next?: Draft) => {
		if (!next) setAddress("");
		setOutcome(undefined);
		changeDraft(next);
	};
	const [error, setError] = useState("");
	const refresh = () => {setError(""); setAccounts(undefined); setRevision(v => v + 1);};
	useEffect(() => {
		let active = true;
		void http.get<GitAccount[]>(endpoint).then(res => {
			if (!active) return;
			if (res.success) setAccounts(res.result);
			else setError(res.message || "读取账号失败");
		});
		return () => {active = false;};
	}, [revision]);
	const update = async (action: "save" | "default" | "delete", body: object) => {
		if (busy) return;
		setBusy(action);
		setError("");
		try {
			const res = await http.post(endpoint, {action, ...body});
			if (!res.success) {
				setError(res.message || "更新账号失败");
				return;
			}
			message.success(action === "delete" ? "已删除账号" : action === "default" ? "已设置服务默认账号" : "已保存账号");
			setDraft(undefined);
			refresh();
		} finally {setBusy("");}
	};
	const origin = httpsOrigin(draft?.origin ?? "");
	const existing = accounts?.find(a => a.id === draft?.id);
	const current = accounts?.find(a => a.origin === origin && a.isDefault && a.id !== draft?.id);
	const duplicate = accounts?.some(a => a.origin === origin && a.username === draft?.username.trim() && a.id !== draft?.id);
	const fieldsValid = origin && draft?.username.trim() && (draft.password || existing?.available) && !duplicate;
	const url = address.trim();
	const validTarget = !!origin && matchesTarget(url, origin);
	const valid = fieldsValid && (!url || validTarget);
	const testing = busy === "testDraft";
	const runTest = async () => {
		if (!draft || !valid || !validTarget || busy) return;
		setBusy("testDraft");
		setOutcome(undefined);
		setError("");
		try {
			setOutcome(await testCredential({id: draft.id, url, draft: {
				origin, username: draft.username.trim(), password: draft.password
			}}));
		} finally {setBusy("");}
	};
	const save = () => {
		if (!draft || !valid) return;
		const apply = () => update("save", {...draft, origin, insecureConfirmed: origin.startsWith("http://"), testUrl: url, username: draft.username.trim(), password: draft.password || undefined});
		if (current && draft.isDefault) {
			modal.confirm({title: "替换 " + origin + " 的默认账号？", content: "原默认账号为 " + current.username + "，已单独绑定的仓库不受影响。",
				okText: "替换", cancelText: "取消", onOk: apply});
		} else void apply();
	};
	const add = () => {
		setError("");
		setDraft({origin: "", username: "", password: "", isDefault: false});
	};
	return <Flex vertical gap={12}>
		<Flex wrap align="center" gap={8} justify="space-between">
			<Text type="secondary">同一协议、主机和端口可共用一个默认账号。仓库单独指定的账号优先。</Text>
			<Flex gap={8}>
				<Button icon={<ReloadOutlined/>} disabled={!!busy} onClick={refresh}>刷新</Button>
				<Button type="primary" icon={<PlusOutlined/>} disabled={!!busy || !accounts} onClick={add}>添加账号</Button>
			</Flex>
		</Flex>
		{!draft && error && <Alert showIcon type="error" title={error}/>}
		<Table<GitAccount> size="small" rowKey="id" dataSource={accounts ?? []} loading={!accounts && !error}
			scroll={{x: 786}} pagination={accounts && accounts.length > 8 ? {pageSize: 8, showSizeChanger: false} : false}
			locale={{emptyText: "暂无账号，可在克隆仓库前添加"}}
			columns={[
				{title: "服务地址", dataIndex: "origin", ellipsis: true},
				{title: "用户名", dataIndex: "username", ellipsis: true},
				{title: "状态", width: 142, render: (_, item) => <>
					{item.isDefault && <Tag color="blue">默认</Tag>}
					<Tag color={!item.available || item.verified === false ? "orange" : item.verified ? "green" : undefined}>
						{accountStatus(item)}
					</Tag>
				</>},
				{title: "指定使用", width: 90, render: (_, item) => item.uses ?
					<Button type="link" size="small" onClick={() => setAssigned(item)}>{item.uses} 处</Button> : "—"},
				{title: "操作", width: 266, render: (_, item) => <Flex gap={2}>
					<Button type="link" size="small" disabled={!!busy || !item.available} onClick={() => setTest(item)}>测试连接</Button>
					{!item.isDefault && <Popconfirm title={"设为 " + item.origin + " 的默认账号？"}
						description="使用自动匹配且没有仓库凭证的仓库将使用此账号。" okText="设为默认" cancelText="取消"
						onConfirm={() => update("default", {id: item.id})}>
						<Button type="link" size="small" disabled={!!busy || !item.available}>设为默认</Button>
					</Popconfirm>}
					<Button type="link" size="small" disabled={!!busy} onClick={() => {
						setError("");
						setAddress(item.testUrl ?? "");
						setDraft({id: item.id, origin: item.origin, username: item.username, isDefault: item.isDefault, password: ""});
					}}>编辑</Button>
					<Popconfirm title={"删除 " + item.username + " 的服务凭证？"}
						description={<div style={{maxWidth: 290, overflowWrap: "anywhere"}}>{item.origin}
							{item.isDefault && <div>该服务将不再有默认账号。</div>}
							{item.uses > 0 && <div>{item.uses} 处指定使用此账号的配置将恢复自动匹配。</div>}
						</div>}
						okText="删除" cancelText="取消" okButtonProps={{danger: true}} onConfirm={() => update("delete", {id: item.id})}>
						<Button danger type="link" size="small" disabled={!!busy}>删除</Button>
					</Popconfirm>
				</Flex>}
			]}/>
		<Flex gap={4} wrap align="center">
			<Text type="secondary">密码或令牌保存在服务端系统凭据库。Windows 可在「凭据管理器 → Windows 凭据 → 普通凭据」查看 SuperToolbox/Git/ 条目。</Text>
			<Button size="small" type="link" disabled={!!busy || !accounts} onClick={() => setLegacy(true)}>管理已有仓库凭证</Button>
		</Flex>
		{assigned && <AssignedRepositories account={assigned} close={() => setAssigned(undefined)}/>}
		{test && <CredentialTest identity={test} close={() => {setTest(undefined); refresh();}}/>}
		{legacy && accounts && <LegacyCredentials accounts={accounts} close={changed => {setLegacy(false); if (changed) refresh();}}/>}
		{draft && <Modal open title={draft.id ? "编辑账号" : "添加账号"} width={460}
			closable={!busy} keyboard={!busy} mask={{closable: !busy}} onCancel={() => {if (!busy) {setError(""); setDraft(undefined);}}}
			okText="保存" cancelText="取消" okButtonProps={{disabled: !valid || testing}} confirmLoading={busy === "save"}
			cancelButtonProps={{disabled: !!busy}} onOk={save}>
			<Form layout="vertical" component="div" disabled={!!busy}>
				<Form.Item label="服务地址" required validateStatus={draft.origin && !origin ? "error" : ""}
					help={draft.origin && !origin ? "请输入 HTTP 或 HTTPS 服务地址，可带端口，不含仓库路径" : undefined}>
					<Input aria-label="服务地址" value={draft.origin} disabled={!!draft.id || !!busy} placeholder="https://gitee.com"
						autoComplete="off" onChange={e => {
							const address = e.target.value;
							setDraft({...draft, origin: address, isDefault: draft.isDefault});
						}}/>
				</Form.Item>
				{origin.startsWith("http://") && <Form.Item><HttpWarning/></Form.Item>}
				<Form.Item label="用户名" required validateStatus={duplicate ? "error" : ""} help={duplicate ? "此服务已有同名账号，请编辑原账号" : undefined}>
					<Input aria-label="用户名" value={draft.username} autoComplete="off" onChange={e => setDraft({...draft, username: e.target.value})}/>
				</Form.Item>
				<Form.Item label="密码或访问令牌" required={!existing?.available}>
					<Input.Password aria-label="密码或访问令牌" value={draft.password} autoComplete="new-password"
						placeholder={existing?.available ? "留空保留原凭证" : "请输入密码或访问令牌"}
						onChange={e => setDraft({...draft, password: e.target.value})} onPressEnter={save}/>
				</Form.Item>
				<Form.Item label="测试仓库地址（可选）" validateStatus={url && !validTarget ? "error" : ""}
					help={url && !validTarget ? "请填写同一协议、主机和端口下的完整仓库地址，不含登录信息" : "随账号保存，清空后保存可移除。测试仅检查读取权限。"}>
					<Flex gap={8}>
						<Input aria-label="测试仓库地址" autoComplete="off" value={address} onPressEnter={runTest}
							placeholder={(origin || "https://gitee.com") + "/team/repo.git"}
							onChange={e => {setAddress(e.target.value); setOutcome(undefined);}}/>
						<Button loading={testing} disabled={!testing && (!!busy || !valid || !validTarget)}
							onClick={runTest}>测试连接</Button>
					</Flex>
				</Form.Item>
				<Flex vertical gap={8}>
					{outcome && <Alert showIcon {...outcome}/>}
					<Checkbox checked={draft.isDefault} onChange={e => setDraft({...draft, isDefault: e.target.checked})}>设为此服务的默认账号</Checkbox>
					{draft.isDefault && <Text type="secondary">{current && "将替换原默认账号 " + current.username + "。"}此服务下自动匹配且没有仓库凭证的仓库会共用该账号。</Text>}
					{error && <Alert type="error" title={error} showIcon/>}
				</Flex>
			</Form>
		</Modal>}
	</Flex>;
}
