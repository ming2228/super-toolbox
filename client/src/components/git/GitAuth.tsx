import {useEffect, useState} from "react";
import {Alert, Button, Checkbox, Flex, Form, Input, Popconfirm, Select, Tag, Typography} from "antd";
import {KeyOutlined, ReloadOutlined} from "@ant-design/icons";
import {CredentialTest} from "./CredentialTest.tsx";
import http from "../../http/defaultInstance.ts";
import {apiUrl} from "../../http/apiBase.ts";

const {Text} = Typography;
export type Auth = {ssh: "agent" | "system" | "key"; key?: string; helper: string};
export type Credentials = {username: string; password: string; remember: boolean; insecureConfirmed: boolean};
type KeyInfo = {name: string; publicKey: string; fingerprint: string; loaded: boolean; remembered: boolean};
type Inventory = {keys: KeyInfo[]; agent: boolean};
type Host = {host: string; fingerprint: string; algorithm: string; trusted: boolean};
export type Manage = <T = object>(action: string, input: object, notice: string) => Promise<T | undefined>;

export function CredentialsForm({url, onRun, label, manage, busy, canSave, onCheckPush}: {
	canSave: boolean;
	onCheckPush?: (credentials?: Credentials) => void;
	url: string; onRun: (credentials?: Credentials, insecureConfirmed?: boolean) => void; label: string; manage?: Manage; busy: string;
}) {
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [remember, setRemember] = useState(false);
	const [confirmed, setConfirmed] = useState(false);
	const insecure = url.startsWith("http://");
	const filled = Boolean(username || password);
	const valid = Boolean(username.trim() && password && (!insecure || confirmed));
	const take = () => {
		if (manage) setUsername("");
		setPassword("");
		setConfirmed(false);
		return {username: username.trim(), password, remember: canSave && !insecure && remember, insecureConfirmed: insecure && confirmed};
	};
	return <Flex vertical gap={10}>
		<Flex gap={8} wrap>
			<Input style={{flex: "1 1 160px"}} aria-label="用户名" placeholder="用户名" value={username}
				autoComplete="off" onChange={e => setUsername(e.target.value)}/>
			<Input.Password style={{flex: "1 1 220px"}} aria-label="密码或访问令牌" placeholder="密码或访问令牌"
				value={password} autoComplete="new-password" onChange={e => setPassword(e.target.value)}/>
		</Flex>
		{insecure ? <Alert type="warning" showIcon title="HTTP 会明文传输凭据，建议使用 HTTPS"
			description={<Checkbox checked={confirmed} onChange={e => setConfirmed(e.target.checked)}>我了解风险，同意仅本次通过 HTTP 连接</Checkbox>}/>
			: canSave ? <>
				<Checkbox checked={remember} onChange={e => setRemember(e.target.checked)}>仅记住当前仓库地址的凭据</Checkbox>
				<Text type="secondary">跨仓库复用请在「服务端设置 → Git 凭据管理 → HTTPS 账号」设置服务默认账号。</Text>
			</> : <Text type="secondary">凭据仅本次使用，不会保存到服务端。</Text>}
		<Flex wrap gap={8}>
			<Button type="primary" loading={!!busy && !busy.startsWith("credential") && !(onCheckPush && busy === "checkPush")} disabled={(filled && !valid) || (!manage && insecure && !confirmed)}
				onClick={() => {setConfirmed(false); onRun(filled ? take() : undefined, insecure && confirmed);}}>{label}</Button>
			{onCheckPush && <Button loading={busy === "checkPush"} disabled={filled && !valid}
				onClick={() => onCheckPush(filled ? take() : undefined)}>预检推送</Button>}
			{canSave && manage && !insecure && <>
				<Button loading={busy === "credentialSave"} disabled={!valid}
					onClick={() => void manage("credentialSave", take(), "已保存此地址的凭据")}>保存仓库凭据</Button>
				<Popconfirm title="清除此地址的凭据？" description="移除后，自动匹配将使用服务默认账号或系统凭据管理器。"
					okText="清除" cancelText="取消" okButtonProps={{danger: true}}
					onConfirm={() => {setUsername(""); setPassword(""); void manage("credentialClear", {}, "已清除此地址的凭据");}}>
					<Button danger loading={busy === "credentialClear"}>清除仓库凭据</Button>
				</Popconfirm>
			</>}
		</Flex>
		<Text type="secondary">{canSave && "留空使用现有认证方式。"}公开仓库的读取测试无法验证推送权限。{onCheckPush && "预检只模拟推送。"}</Text>
	</Flex>;
}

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

export function KeyPicker({value, onChange}: {value: Auth; onChange: (next: Auth) => void}) {
	const {data, error} = useInventory(0);
	return <Form.Item label="指定私钥" extra={error || "加密私钥请先在「SSH 密钥」中加载到 SSH Agent。"}>
		<Select placeholder="选择服务端 ~/.ssh 中的密钥" loading={!data && !error} value={value.key}
			options={data?.keys.map(k => ({value: k.name, label: k.name + (k.loaded ? " · 已加载" : "")}))}
			onChange={key => onChange({...value, key})}/>
	</Form.Item>;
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
