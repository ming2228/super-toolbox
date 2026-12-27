import {useEffect, useState} from "react";
import {Alert, Button, Checkbox, Flex, Modal, Input, Popconfirm, Select, Tag, Typography} from "antd";
import {KeyOutlined, ReloadOutlined} from "@ant-design/icons";
import {CredentialTest} from "./CredentialTest.tsx";
import http from "../../http/defaultInstance.ts";
import {apiUrl} from "../../http/apiBase.ts";
import {accountStatus, matchesTarget, type GitAccount, type RemoteAccounts} from "./gitAccountsModel.ts";
import {httpRisk, serviceAccounts, sshAddress, sshSummary, type Auth, type CredentialChoice} from "./gitRemoteAuth.ts";
import {AddressInput} from "./RemoteManager.tsx";
export type {Auth} from "./gitRemoteAuth.ts";

const {Text} = Typography;
type KeyInfo = {name: string; publicKey: string; fingerprint: string; loaded: boolean; remembered: boolean};
type Inventory = {keys: KeyInfo[]; agent: boolean};
type Host = {host: string; fingerprint: string; algorithm: string; trusted: boolean};
export type Manage = <T = object>(action: string, input: object, notice: string) => Promise<T | undefined>;

function useInventory(refresh: number) {
	const [data, setData] = useState<Inventory>();
	const [error, setError] = useState("");
	useEffect(() => {
		let active = true;
		setError("");
		void http.post<Inventory>(apiUrl("/git/ssh"), {action: "sshList"}).then(res => {
			if (!active) return;
			if (res.success) setData(res.result);
			else setError(res.message || "无法读取 SSH 密钥");
		});
		return () => {active = false;};
	}, [refresh]);
	return {data, error};
}

export type CredentialPrompt = {
	url: string; label: string; reason?: string; remote?: string; info?: RemoteAccounts;
	bound?: Auth; fallback?: Auth; retry: boolean; changesRemote: boolean; head?: string;
};

function SshKeyInput({value, change}: {value?: string; change: (name: string) => void}) {
	const {data, error} = useInventory(0);
	return <>
		<Select aria-label="指定私钥" placeholder="选择服务端 ~/.ssh 中的密钥" value={value}
			loading={!data && !error} onChange={change} options={data?.keys.map(k => ({
				value: k.name, label: k.name + (k.loaded ? " · 已加载" : "")
			}))}/>
		<Text type={error ? "danger" : "secondary"}>{error || "可在凭证管理中生成密钥或将加密私钥加载到 SSH Agent。"}</Text>
	</>;
}

export function CredentialDialog({prompt, canSave, finish}: {
	prompt: CredentialPrompt; canSave: boolean; finish: (choice?: CredentialChoice) => void;
}) {
	const {fallback, label, remote, retry, reason} = prompt;
	const [draft, setDraft] = useState(prompt.url);
	const url = draft.trim();
	const changed = url !== prompt.url;
	const info = changed ? undefined : prompt.info;
	const bound = changed ? undefined : prompt.bound;
	const ssh = sshAddress(url);
	const [list, setList] = useState<GitAccount[]>();
	const accounts = list && serviceAccounts(url, list);
	const [error, setError] = useState("");
	const [selection, select] = useState<string>();
	const [key, setKey] = useState<string>();
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [remember, setRemember] = useState(false);
	const [isDefault, setDefault] = useState(false);
	useEffect(() => {
		if (ssh || !canSave) return;
		let active = true;
		void http.get<GitAccount[]>(apiUrl("/git/credentials")).then(res => {
			if (!active) return;
			if (res.success) setList(res.result);
			else setError(res.message || "读取凭证失败");
		});
		return () => {active = false;};
	}, [ssh, canSave]);
	const input = selection === "input";
	const editing = canSave && (input || changed);
	const reset = (value?: string) => {
		select(value); setKey(undefined); setUsername(""); setPassword(""); setRemember(false); setDefault(false);
	};
	const options = [
		...(ssh ? [
			...(bound ? [{value:"bound", label:sshSummary(bound) + "（已绑定）"}] : []),
			...(fallback ? [{value:"default", label:sshSummary(fallback) + "（仓库默认）"}] : []),
			{value:"agent", label:"SSH Agent"}, {value:"system", label:"系统 OpenSSH"}
		] : [
			...(info?.legacyUser ? [{value:"legacy", label:info.legacyUser + "（仓库凭证）"}] : []),
			...(accounts ?? []).map(a => ({value:a.id, disabled:!a.available, label:a.username +
				(a.isDefault ? "（默认）" : "") + (a.id === info?.selection ? "（已绑定）" : "") +
				(!a.available || a.verified === false ? "（" + accountStatus(a) + "）" : "")})),
			{value:"anonymous", label:"匿名访问"},
			...(canSave ? [{value:"system", label:"系统凭据管理器"}] : [])
		]),
		{value:"input", label:"+ 输入凭证"}
	];
	const duplicate = input && remember && !ssh && accounts?.some(account => account.username === username.trim());
	const validAddress = !changed || (ssh ? matchesTarget(url) : /^https?:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?\/[\w./~+-]+$/.test(url));
	const valid = validAddress && !!selection && !duplicate && (!input || (ssh ? !!key : !!username.trim() && !!password));
	const apply = (choice: CredentialChoice) => finish(changed ? {...choice, candidate:url} : choice);
	const confirm = () => {
		if (!valid) return;
		if (ssh) {
			const auth: Auth | undefined = selection === "bound" ? bound : selection === "default" ? fallback :
				input ? {ssh:"key", key, helper:"none"} : {ssh:selection === "agent" ? "agent" : "system", helper:"none"};
			apply({auth, bind:!input || remember, isDefault:remember && isDefault});
		} else if (input) {
			apply({credentials:{username:username.trim(), password, remember, isDefault:remember && isDefault}});
		} else apply({selection});
	};
	return <Modal open title={retry ? "认证失败，请重新选择凭证" : "选择凭证"} width={500}
		okText={(changed && prompt.changesRemote ? "验证并修改地址后" : "确认") + (retry ? "重试" : "") + label} cancelText="取消" onCancel={() => finish()} onOk={confirm}
		okButtonProps={{disabled:!valid}}>
		<Flex vertical gap={12} style={{overflowWrap:"anywhere"}}>
			<Text>{remote && <Tag>{remote}</Tag>}{prompt.head && <Tag>{prompt.head.slice(0,10)}</Tag>}{prompt.url}</Text>
			{reason && <Alert showIcon type={retry ? "error" : "info"} title={reason}/>}
			{!editing && url.startsWith("http://") && <Alert type="warning" showIcon title={httpRisk}/>}
			{error && <Alert type="error" showIcon title={error}/>}
			<Select aria-label="选择凭证" placeholder="选择凭证" value={selection} options={options}
				loading={!ssh && canSave && !accounts && !error} onChange={reset}/>
			{editing && <AddressInput value={draft} change={next => {setDraft(next); reset("input");}}/>}
			{!validAddress && <Text type="danger">请输入完整的 HTTP、HTTPS 或 SSH 仓库地址，不含密码或令牌。</Text>}
			{changed && validAddress && <Alert type="warning" showIcon title={"请核对" + label + "目标和端口"}
				description={prompt.changesRemote ? "确认后将验证并更新此远端地址，再执行操作。即使后续操作失败，已验证的地址也会保留。" : "确认后将使用上方新地址。"}/>}
			{input && (ssh ? <SshKeyInput value={key} change={setKey}/> : <>
				<Input aria-label="账号" autoComplete="off" placeholder="账号" value={username} onChange={e => setUsername(e.target.value)}/>
				<Input.Password aria-label="密码或访问令牌" autoComplete="new-password" placeholder="密码或访问令牌"
					value={password} onChange={e => setPassword(e.target.value)} onPressEnter={changed ? undefined : confirm}/>
			</>)}
			{input && canSave && <Flex wrap gap={12}>
				<Checkbox checked={remember} onChange={e => {setRemember(e.target.checked); setDefault(false);}}>存储凭证</Checkbox>
				{remember && <Checkbox checked={isDefault} onChange={e => setDefault(e.target.checked)}>
					{ssh ? "设为仓库默认" : "设为此服务默认"}
				</Checkbox>}
			</Flex>}
			{duplicate && <Text type="danger">此服务已有同名账号。请在凭证管理中更新，或取消勾选“存储凭证”后仅本次使用。</Text>}
			<Text type="secondary">{input && !remember ? "输入的凭证仅用于本次操作。" : selection === "anonymous" ?
				"匿名访问不会绑定凭证。" : ssh ? "操作成功后会将所选 SSH 身份绑定到此远端。" : input ?
				<>{/^https:\/\/github\.com(?::443)?\//i.test(url) && "若匿名读取成功，将通过 GitHub API 核实账号和令牌。"}
					操作成功后保存并绑定凭证。无法验证身份时标记为未验证，明确无效的凭证不会保存。</> :
				"选择已保存的账号后，操作成功时会绑定到此远端。绑定不代表有推送权限。"}</Text>
		</Flex>
	</Modal>;
}

export function SshHost({manage, busy}: {manage: Manage; busy: string}) {
	const [host, setHost] = useState<Host>();
	return <Flex vertical gap={8}>
		<Flex>
			<Button loading={busy === "sshScan"} onClick={async () => {
				setHost(undefined);
				setHost(await manage<Host>("sshScan", {}, ""));
			}}>核对 SSH 主机指纹</Button>
		</Flex>
		{host?.trusted && <Alert type="success" title={host.host + " · 指纹已信任"} description={host.fingerprint}/>}
		{host && !host.trusted && <Alert type="warning" title={host.host + " · " + host.algorithm} showIcon description={<Flex vertical gap={8}>
			<Text code copyable style={{overflowWrap: "anywhere"}}>{host.fingerprint}</Text>
			<Text>请通过官方文档或管理员核实指纹，确认一致后再信任此主机。</Text>
			<Flex gap={8}>
				<Button type="primary" loading={busy === "sshTrust"} onClick={async () => {
					const result = await manage("sshTrust", {fingerprint: host.fingerprint}, "已信任此主机，可重新连接");
					if (result) setHost(undefined);
				}}>信任此指纹</Button>
				<Button onClick={() => setHost(undefined)}>取消</Button>
			</Flex>
		</Flex>}/>}
	</Flex>;
}

export function SshKeys({manage, busy}: {manage: Manage; busy: string}) {
	const [testing, setTesting] = useState("");
	const [refresh, setRefresh] = useState(0);
	const {data, error} = useInventory(refresh);
	const [selected, setSelected] = useState("");
	const [name, setName] = useState("");
	const [passphrase, setPassphrase] = useState("");
	const [remember, setRemember] = useState(false);
	const [creating, setCreating] = useState(false);
	const key = data?.keys.find(k => k.name === selected) ?? data?.keys[0];
	const generate = creating || !key;
	const validName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(name.trim())
		&& !/(?:\.pub|\.)$/i.test(name.trim())
		&& !/^(?:config|known_hosts2?|authorized_keys|environment|rc|con|nul|aux|prn|com\d|lpt\d)(?:\.|$)/i.test(name.trim());
	const clear = () => {setPassphrase(""); setRemember(false);};
	const run = async (action: string, notice: string) => {
		const target = generate ? name.trim() : key.name;
		clear();
		const result = await manage(action, action === "sshRemove" || action === "sshForget" ? {key: target} : {key: target, passphrase, remember}, notice);
		setRefresh(v => v + 1);
		if (result) {
			setCreating(false); setSelected(target); setName("");
		}
	};
	return <Flex vertical gap={12}>
		<Flex align="center" gap={6} wrap>
			<Text strong>服务端系统用户的 ~/.ssh</Text>
			{data && <Tag color={data.agent ? "green" : "default"}>{data.agent ? "SSH Agent 已连接" : "SSH Agent 未连接"}</Tag>}
			<Button size="small" icon={<ReloadOutlined/>} loading={!data && !error}
				onClick={() => {clear(); setRefresh(v => v + 1);}}>刷新</Button>
		</Flex>
		{error && <Alert type="error" title={error}/>}
		{data && !data.agent && <Text type="secondary">请在系统中启动 ssh-agent 后刷新。未加密的指定私钥可直接使用。</Text>}
		{key && <Flex gap={8}>
			<Select style={{flex: 1, minWidth: 0}} aria-label="SSH 密钥" value={generate ? undefined : key.name} placeholder="选择已有密钥"
				options={data?.keys.map(k => ({value: k.name, label: k.name + (k.loaded ? " · 已加载" : "")}))}
				onChange={n => {clear(); setSelected(n); setCreating(false);}}/>
			<Button disabled={creating} onClick={() => {clear(); setCreating(true);}}>新建密钥</Button>
		</Flex>}
		{data && (generate ? <>
			<Text strong>生成 Ed25519 密钥对</Text>
			<Input value={name} aria-label="新密钥文件名" placeholder="文件名，例如 id_ed25519_work" onChange={e => setName(e.target.value)}/>
			{!!name && !validName && <Text type="danger">请以英文字母或数字开头，可含点、下划线和短横线。最多 100 个字符，不能使用保留名称或 .pub 后缀。</Text>}
		</> : <>
			<Text style={{overflowWrap: "anywhere"}}>指纹 <Text code>{key.fingerprint}</Text></Text>
			<Flex wrap align="center" gap={12}>
				<Text copyable={{text: key.publicKey}}>复制公钥</Text>
				<Button size="small" onClick={() => {clear(); setTesting(key.name);}}>测试连接</Button>
				{testing && <CredentialTest identity={testing} close={() => setTesting("")}/>}
				{key.remembered && <Popconfirm title="清除此私钥已保存的密码？" okText="清除" cancelText="取消"
					onConfirm={() => run("sshForget", "已清除私钥密码")}><Button size="small" danger>清除已存密码</Button></Popconfirm>}
			</Flex>
			<Text type="secondary">请将公钥添加到远端平台账号。私钥仅保留在 Git 所在机器。</Text>
		</>)}
		{data && (generate || !key.loaded) && <>
			<Input.Password aria-label="私钥密码" value={passphrase} placeholder={generate ? "私钥密码（建议设置）" : "私钥密码（可选）"}
				onChange={e => setPassphrase(e.target.value)} autoComplete="new-password"/>
			<Checkbox checked={remember} onChange={e => setRemember(e.target.checked)}>将私钥密码保存在服务端系统凭据库</Checkbox>
		</>}
		{data && <Flex gap={8}>
			{generate ? <Button icon={<KeyOutlined/>} type="primary" disabled={!validName} loading={busy === "sshGenerate"}
				onClick={() => run("sshGenerate", "密钥已生成，请复制公钥并添加到远端平台")}>生成密钥对</Button>
				: key.loaded ? <Popconfirm title="从 SSH Agent 移除此密钥？" description="本地密钥文件会保留。" okText="移除" cancelText="取消"
					onConfirm={() => run("sshRemove", "已从 SSH Agent 移除密钥")}><Button loading={busy === "sshRemove"}>从 Agent 移除</Button></Popconfirm>
				: <Button type="primary" disabled={!data.agent && (!remember || !passphrase)} loading={busy === "sshLoad"}
					onClick={() => run("sshLoad", "已加载到 SSH Agent")}>{data.agent ? "加载到 SSH Agent" : "验证并保存私钥密码"}</Button>}
		</Flex>}
	</Flex>;
}
