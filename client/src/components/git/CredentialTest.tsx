import {useEffect, useState} from "react";
import {Alert, Button, Flex, Input, Modal, Popconfirm, Segmented, Select, Typography, message} from "antd";
import http from "../../http/defaultInstance.ts";
import {apiUrl} from "../../http/apiBase.ts";
import {assignedTargets, httpsOrigin, matchesTarget, type GitAccount, type Target} from "./gitAccountsModel.ts";

const {Text} = Typography;
const timeout = 150_000;

function useTargets() {
	const [items, setItems] = useState<Target[]>();
	const [error, setError] = useState("");
	const [revision, setRevision] = useState(0);
	useEffect(() => {
		let active = true;
		void http.get<Target[]>(apiUrl("/git/credential-targets"), {timeout}).then(res => {
			if (!active) return;
			if (res.success) setItems(res.result);
			else setError(res.message || "读取仓库失败");
		});
		return () => {active = false;};
	}, [revision]);
	return {items, error, reload: () => {setItems(undefined); setError(""); setRevision(v => v + 1);}};
}

function TargetSelect({items, index, select, loading, disabled}: {
	items: Target[]; index: number; select: (index: number) => void; loading: boolean; disabled: boolean;
}) {
	return <Select aria-label="测试仓库" placeholder={loading ? "正在读取仓库" : "暂无匹配的仓库"}
		showSearch={{optionFilterProp: "label"}} style={{width: "100%"}} loading={loading} disabled={disabled || loading || !items.length}
		value={items[index] ? index : undefined} onChange={select}
		options={items.map((target, i) => ({value: i, label: target.repoName + " · " + target.remote + " · " + target.url}))}/>;
}

export type Outcome = {type: "error" | "warning" | "success"; title: string};

export async function testCredential(body: {
	url: string; repoId?: string; remote?: string; id?: string; key?: string;
	draft?: {origin: string; username: string; password: string};
}): Promise<Outcome> {
	const res = await http.post<{authenticated: boolean | null}>(apiUrl("/git/credential-test"), {...body, insecureConfirmed: body.url.startsWith("http://")}, {timeout});
	if (!res.success) return {type: "error", title: res.message || "连接失败，请检查仓库地址和读取权限"};
	if (body.key) return {type: "success", title: "使用所选 SSH 配置可以读取此仓库"};
	if (res.result?.authenticated === true) return {type: "success", title: "认证成功，可以读取此仓库"};
	return {type: "warning", title: "此仓库允许匿名读取，未验证凭证。请改用需要认证的仓库测试。"};
}

export function CredentialTest({identity, close}: {identity: GitAccount | string; close: () => void}) {
	const {items, error, reload} = useTargets();
	const savedAddress = typeof identity === "string" ? "" : identity.testUrl ?? "";
	const [source, setSource] = useState(savedAddress ? "manual" : "");
	const [index, setIndex] = useState(0);
	const [address, setAddress] = useState(savedAddress);
	const [busy, setBusy] = useState(false);
	const [outcome, setOutcome] = useState<Outcome>();
	const origin = typeof identity === "string" ? undefined : identity.origin;
	const matches = items?.filter(item => matchesTarget(item.url, origin)) ?? [];
	const mode = source || ((items || error) && !matches.length ? "manual" : "registered");
	const selected = mode === "registered" ? matches[index] : undefined;
	const url = selected?.url ?? (mode === "manual" ? address.trim() : "");
	const valid = matchesTarget(url, origin);
	const run = async () => {
		if (!valid || busy) return;
		setOutcome(undefined);
		setBusy(true);
		try {
			setOutcome(await testCredential({
				...(typeof identity === "string" ? {key: identity} : {id: identity.id}),
				url, repoId: selected?.repoId, remote: selected?.remote
			}));
		} finally {setBusy(false);}
	};
	return <Modal open title={origin ? "测试账号" : "测试 SSH 密钥"} width={540} okText="测试连接" cancelText="关闭"
		onOk={run} okButtonProps={{disabled: !valid}} confirmLoading={busy} closable={!busy} keyboard={!busy}
		mask={{closable: !busy}} cancelButtonProps={{disabled: busy}} onCancel={close}>
		<Flex vertical gap={12}>
			<Text strong style={{overflowWrap: "anywhere"}}>{typeof identity === "string" ? identity : identity.username + " · " + identity.origin}</Text>
			<Segmented disabled={busy} value={mode} options={[{value: "registered", label: "已登记仓库"}, {value: "manual", label: "手动输入"}]}
				onChange={next => {setOutcome(undefined); setSource(String(next));}}/>
			{error && <Alert showIcon type="warning" title={error} action={<Button disabled={busy} onClick={() => {setOutcome(undefined); reload();}}>重试读取</Button>}/>}
			{mode === "registered" ? <>
				<TargetSelect items={matches} index={index} loading={!items && !error} disabled={busy}
					select={value => {setIndex(value); setOutcome(undefined);}}/>
				{selected && <Text code style={{overflowWrap: "anywhere"}}>{selected.url}</Text>}
			</> : <>
				<Input value={address} aria-label="测试仓库地址" disabled={busy} autoComplete="off" onPressEnter={run}
					placeholder={origin ? origin + "/team/repo.git" : "git@host:team/repo.git"}
					onChange={event => {setAddress(event.target.value); setOutcome(undefined);}}/>
				{origin && <Text type="secondary">此处修改仅用于本次测试，保存地址请编辑账号。</Text>}
				{url && !valid && <Text type="danger">{origin ? "请填写同一协议、主机和端口下的完整仓库地址" : "请填写 SSH 仓库地址"}，请勿包含密码或令牌。</Text>}
			</>}
			{origin?.startsWith("http://") && <HttpWarning/>}
			<Text type="secondary">仅使用所选{origin ? "账号" : "密钥"}测试读取权限，不验证推送权限，也不更改仓库配置。</Text>
			{outcome && <Alert showIcon {...outcome}/>}
		</Flex>
	</Modal>;
}

export function HttpWarning() {
	return <Alert showIcon type="warning" title="HTTP 明文传输" description="账号、密码或令牌可能被沿途读取。建议使用 HTTPS 或 SSH。"/>;
}

export function AssignedRepositories({account, close}: {account: GitAccount; close: () => void}) {
	const {items, error, reload} = useTargets();
	const targets = assignedTargets(items ?? [], account);
	return <Modal open title="指定使用此账号的仓库" footer={null} onCancel={close}>
		<Flex vertical gap={12} style={{overflowWrap: "anywhere"}}>
			<Text strong>{account.username} · {account.origin}</Text>
			{error ? <Alert type="error" title={error} action={<Button onClick={reload}>重试</Button>}/>
				: !items ? <Text>正在读取仓库…</Text> : !targets.length ? <Text>没有找到可访问的绑定仓库。</Text>
				: targets.map(item => <Flex vertical key={JSON.stringify([item.repoId, item.remote])}>
					<Text>{item.repoName} · {item.remote}</Text><Text type="secondary">{item.url}</Text>
				</Flex>)}
			<Text type="secondary">此处仅列出显式绑定的远端，不包含使用默认账号的仓库。</Text>
		</Flex>
	</Modal>;
}

export function LegacyCredentials({accounts, close}: {accounts: GitAccount[]; close: (changed: boolean) => void}) {
	const {items, error, reload} = useTargets();
	const [index, setIndex] = useState(0);
	const [failure, setFailure] = useState("");
	const [busy, setBusy] = useState(false);
	const legacy = [...new Map(items?.filter(item => item.legacyUser).map(item => [item.url, item])).values()];
	const target = legacy[index];
	const origin = target && httpsOrigin(target.url.slice(0, target.url.indexOf("/", target.url.indexOf("://") + 3)));
	const duplicate = accounts.find(item => item.origin === origin && item.username === target?.legacyUser);
	const change = async (action: "promote" | "credentialClear") => {
		if (!target || busy) return;
		setFailure("");
		setBusy(true);
		try {
			const res = await http.post(apiUrl("/git/repos/" + encodeURIComponent(target.repoId) + "/remote"),
				{action, remote: target.remote, url: target.url, insecureConfirmed: target.url.startsWith("http://")}, {timeout});
			if (!res.success) {setFailure(res.message || "操作失败"); return;}
			message.success(action === "promote" ? "已复制为服务默认账号，原仓库凭证已保留" : "已清除仓库凭证");
			close(true);
		} finally {setBusy(false);}
	};
	return <Modal open title="管理已有仓库凭证" width={540} footer={null} closable={!busy}
		keyboard={!busy} mask={{closable: !busy}} onCancel={() => close(false)}>
		<Flex vertical gap={12}>
			{error && <Alert type="error" title={error} action={<Button onClick={reload}>重试</Button>}/>}
			{items && !legacy.length ? <Text type="secondary">已登记仓库中没有单独保存的仓库凭证。</Text> :
				<TargetSelect items={legacy} index={index} loading={!items && !error} disabled={busy}
					select={value => {setIndex(value); setFailure("");}}/>}
			{target && <>
				<Text code style={{overflowWrap: "anywhere"}}>{target.url}</Text>
				<Text>用户名　{target.legacyUser}</Text>
				<Text type="secondary">{duplicate ? "此服务已有同名账号，请直接编辑该账号。" : "复制后两份凭证分别保存。自动匹配仍优先使用仓库凭证，清除后才会跟随服务默认账号。"}</Text>
				{failure && <Alert showIcon type="error" title={failure}/>}
				<Flex gap={8} justify="end" wrap>
					<Popconfirm title="清除已保存的仓库凭证？" description="所有使用此完整地址的仓库都会受到影响。服务账号保留。"
						okText="清除" cancelText="取消" onConfirm={() => change("credentialClear")}>
						<Button danger disabled={busy}>清除仓库凭证</Button>
					</Popconfirm>
					<Popconfirm title={"设为 " + origin + " 的默认账号？"} description="将替换此服务的默认账号，原仓库凭证保留。"
						okText="确认复用" cancelText="取消" onConfirm={() => change("promote")}>
						<Button type="primary" disabled={busy || !!duplicate}>将仓库凭证设为服务默认</Button>
					</Popconfirm>
				</Flex>
			</>}
		</Flex>
	</Modal>;
}
