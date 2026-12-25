import {useEffect, useState} from "react";
import {Alert, Button, Divider, Dropdown, Flex, Form, Input, Modal, Popconfirm, Select, Space, Spin, Tabs, Tag, Typography, message, theme} from "antd";
import {BranchesOutlined, CloudOutlined, DownOutlined, KeyOutlined, PlusOutlined, ReloadOutlined} from "@ant-design/icons";
import {Link} from "react-router-dom";
import GitTransfer from "./GitTransfer.tsx";
import {fetchOthers, transferBody, type Target} from "./gitTransfer.ts";
import type {BranchSnapshot} from "./gitBranchPicker.ts";
import BranchComparison from "./BranchComparison.tsx";
import type {GitAccess} from "../../http/git.ts";
import http from "../../http/defaultInstance.ts";
import {apiUrl} from "../../http/apiBase.ts";
import {CredentialsForm, KeyPicker, SshHost, SshKeys, type Auth, type Credentials, type Manage} from "./GitAuth.tsx";
import {useKeepAliveActive} from "../../layout/keepAliveActive";
import {GitAccounts, RemoteAccountSelect} from "./GitAccounts.tsx";
import type {RemoteAccounts} from "./gitAccountsModel.ts";
import "./GitRemote.css";

type Props = {
	onBranches: (state: BranchSnapshot | undefined) => void;
	access: GitAccess;
	repoId: string | null; worktree?: string; disabled: boolean; revision: number;
	onRefresh: () => void; onCloned: (id: string) => void;
	cloneRequested: boolean; onCloneHandled: () => void; onBusyChange: (busy: boolean) => void;
};
type Pending = {action: string; body: object; url: string; remote: string; success: string; label: string};
type RemoteBranch = {remote: string; branch: string; hash: string};
type Snapshot = {
	tracking: BranchSnapshot["tracking"]; pushRemote: string | null;
	current: string; head: string; upstream: string; counts: {ahead: number; behind: number} | null;
	branches: RemoteBranch[]; remotes: {name: string; url: string | null; saved?: boolean; https?: RemoteAccounts}[]; auth: Auth; systemHelper: string;
};
const sshAddress = (url: string) => /^ssh:\/\/|^[\w.-]+@[\w.-]+:/.test(url);
const sshDenied = "只有 root 可使用服务端 SSH 身份，请改用 HTTPS。";
const initialAuth: Auth = {ssh: "agent", helper: "system"};
const {Text} = Typography;
const timeout = 150_000;

function AuthOptions({value, onChange, systemHelper}: {
	value: Auth; onChange: (value: Auth) => void; systemHelper?: string;
}) {
	return <div className="git-auth-options">
		<Form.Item label="SSH 身份">
			<Select value={value.ssh} onChange={ssh => onChange({helper: value.helper, ssh})} options={[
				{value: "agent", label: "优先使用 SSH Agent（不自动查找默认密钥文件）"},
				{value: "system", label: "使用系统 OpenSSH 配置与默认身份"},
				{value: "key", label: "使用指定私钥文件"}
			]}/>
		</Form.Item>
		{value.ssh === "key" && <KeyPicker value={value} onChange={onChange}/>}
		<Form.Item label="HTTPS 凭据管理器">
			<Select value={value.helper} onChange={helper => onChange({...value, helper})} options={[
				{value: "system", label: "自动识别 Git 安全凭据管理器" + (systemHelper === undefined ? "" : `（${systemHelper || "未检测到"}）`)},
				{value: "osxkeychain", label: "macOS 钥匙串"},
				{value: "manager", label: "Git Credential Manager"},
				{value: "manager-core", label: "Git Credential Manager Core"},
				{value: "libsecret", label: "Linux Secret Service（libsecret）"},
				{value: "cache", label: "Git 内存缓存（cache）"},
				{value: "none", label: "不使用凭据管理器"}
			]}/>
		</Form.Item>
	</div>;
}

export function GitCredentialsSettings() {
	const [tab, setTab] = useState("accounts");
	const [target, setTarget] = useState("");
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState("");
	const clear = () => {setError(""); setNotice("");};
	const manage: Manage = async <T,>(action: string, input: object, success: string) => {
		if (busy) return;
		setBusy(action); clear();
		try {
			const res = await http.post<T>(apiUrl("/git/ssh"), {action, url: target.trim(), ...input}, {timeout});
			if (!res.success) {setError(res.message || "操作失败"); return;}
			setNotice(success);
			return res.result;
		} finally {setBusy("");}
	};
	return <Flex vertical gap={6} style={{maxWidth: 1100}}>
		<Text type="secondary">只有 root 可以使用服务端保存的凭据和 SSH 身份。</Text>
		{error && <Alert showIcon type="error" title={error}/>}
		{notice && <Alert showIcon type="success" title={notice}/>}
		<Tabs destroyOnHidden activeKey={tab} onChange={key => {clear(); setTab(key);}} items={[
			{key: "accounts", label: "HTTPS 账号", disabled: !!busy, children: <GitAccounts busy={busy} setBusy={setBusy}/>},
			{key: "keys", label: "SSH 密钥", disabled: !!busy, children: <Form layout="vertical" disabled={!!busy} component="div" style={{maxWidth: 740}}>
				<SshKeys busy={busy} manage={manage}/>
			</Form>},
			{key: "host", label: "SSH 主机", disabled: !!busy, children: <Flex vertical gap={10} style={{maxWidth: 740}}>
				<Text type="secondary">首次使用 SSH 连接前，请先核对服务器主机指纹。</Text>
				<Input disabled={!!busy} value={target} aria-label="SSH 地址" onChange={e => {setTarget(e.target.value); clear();}} placeholder="git@host:team/repo.git"/>
				{sshAddress(target.trim()) && <SshHost key={target.trim()} busy={busy} manage={manage}/>}
			</Flex>}
		]}/>
	</Flex>;
}

export default function GitRemote(props: Props) {
	// Reset pending confirmations and form data whenever the user switches worktrees.
	return <RemotePanel key={JSON.stringify([props.repoId, props.worktree, props.access.credentials, props.access.system])} {...props}/>;
}

function RemotePanel({onBranches, access, repoId, worktree, disabled, revision, onRefresh, onCloned, cloneRequested, onCloneHandled, onBusyChange}: Props) {
	const {token} = theme.useToken();
	const visible = useKeepAliveActive();
	const [tab, setTab] = useState("");
	const [pending, setPending] = useState<Pending>();
	const [snapshot, setSnapshot] = useState<Snapshot>();
	const [failure, setFailure] = useState<{title: string; message: string; compare?: {head:string; ref:string}}>();
	const [unverified, setUnverified] = useState(false);
	const [selectedRemote, setRemote] = useState("");
	const [branch, setBranch] = useState("");
	const [local, setLocal] = useState("");
	const [auth, setAuth] = useState(initialAuth);
	const [newAuth, setNewAuth] = useState(initialAuth);
	const [busy, setBusy] = useState("");
	const [refresh, setRefresh] = useState(0);
	const [readError, setReadError] = useState("");
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [name, setName] = useState("origin");
	const [url, setUrl] = useState("");
	const [source, setSource] = useState("");
	const [path, setPath] = useState("");
	const base = repoId ? apiUrl("/git/repos/" + encodeURIComponent(repoId) + "/remote") : "";
	const endpoint = base && worktree ? base + "?worktree=" + encodeURIComponent(worktree) : base;
	const reload = () => setRefresh(n => n + 1);

	useEffect(() => {
		if (!cloneRequested) return;
		setTab("clone");
		setError("");
		setNotice("");
		onCloneHandled();
	}, [cloneRequested, onCloneHandled]);

	useEffect(() => {
		if (!endpoint || !visible) return;
		let active = true;
		setReadError("");
		void http.get<Snapshot>(endpoint).then(res => {
			if (!active) return;
			if (!res.success || !res.result) {
				setReadError(res.message || "读取远端状态失败");
				setSnapshot(undefined);
				return;
			}
			const next = res.result;
			setSnapshot(next);
			setAuth(next.auth);
			setRemote(prev => next.remotes.some(item => item.name === prev) ? prev : "");
		});
		return () => {active = false;};
	}, [endpoint, revision, refresh, visible]);

	useEffect(() => {
		onBranches(snapshot && repoId ? {repoId, worktree, branches:snapshot.branches,
			tracking:snapshot.tracking ?? [], remotes:snapshot.remotes.map(({name,url}) => ({name,url}))} : undefined);
	}, [snapshot, repoId, worktree, onBranches]);

	const current = snapshot?.current || "";
	const head = snapshot?.head || "";
	const counts = snapshot?.counts;
	const upstream = snapshot?.upstream || "";
	// Inspecting another remote in the dialog must never redirect a toolbar push.
	const tracked = snapshot?.remotes.find(item => upstream.startsWith(item.name + "/"))?.name;
	const remote = (tab && selectedRemote) || tracked || selectedRemote || snapshot?.remotes[0]?.name || "";
	const destination = snapshot?.remotes.find(item => item.name === remote);
	const address = destination?.url;
	const retry = pending?.url === address && pending?.remote === remote ? pending : undefined;
	const branches = snapshot?.branches.filter(item => item.remote === remote) ?? [];
	const selected = branches.find(item => item.branch === branch);
	const target = upstream.startsWith(remote + "/") ? upstream.slice(remote.length + 1) : current;
	const sshBlocked = !!address && sshAddress(address) && !access.credentials;
	const blocked = sshBlocked ? sshDenied : !address ? "请检查远端地址" : !current ? "请先检出本地分支" :
		!head ? "请先创建提交" : !target ? "请先设置对应的上游分支" : "";
	const locked = disabled || Boolean(busy);
	const guard = {current, head, branch: target, temporary: !!upstream && tracked !== remote, confirm: remote + "/" + target};
	const confirm = remote + "/" + target;
	const uncachedTarget = !blocked && !branches.some(item => item.branch === target);
	const firstPushHint = `本地未记录 ${confirm}。可先抓取确认，首次推送会尝试创建远端分支 ${target}。`;
	const changeTab = (key: string) => {
		setTab(key); setNotice(""); setError("");
		if (key !== "auth") setPending(undefined);
		if (!key) {
			setAuth(snapshot?.auth ?? initialAuth); setSource(""); setUrl(""); setPath(""); setNewAuth(initialAuth);
			if (tracked) { setRemote(""); setBranch(""); }
		}
	};
	const canUse = (item: {url: string | null}) => !!item.url && (!sshAddress(item.url) || access.credentials);
	const pushMany = async (targets: Target[], report: (ref: string, result: {success: boolean; message: string}) => void, credentials?: Credentials) => {
		if (locked || !snapshot || (credentials && targets.length !== 1)) return;
		setBusy("push"); onBusyChange(true);
		try {
			for (const item of targets) {
				const res = await http.post(endpoint, {action:"push", ...transferBody(snapshot, item, true), credentials}, {timeout});
				report(item.ref, {success:res.success, message:res.message || "推送失败"});
			}
		} finally {
			reload(); onRefresh(); setBusy(""); onBusyChange(false);
		}
	};
	const submit = async (action: string, body: object, success: string, credentials?: Credentials) => {
		if (locked) return;
		const input = (action === "clone" ? source : action === "add" ? url : "").trim();
		if (/^https?:\/\/[^/]*@|^ssh:\/\/[^/]*:[^/]*@|[?#]|-----BEGIN .*PRIVATE KEY-----/i.test(input)) {
			setError("请移除地址中的用户名密码、令牌或查询参数，改用 SSH 或系统凭据管理器");
			return;
		}
		setBusy(action); setError(""); setNotice(""); setUnverified(false); onBusyChange(true);
		try {
			const cloning = action === "clone";
			const operation = {remote, url:address, confirm, setup:false, ...body};
			if ((action === "pull" || action === "fetchAll") && snapshot) {
				const warnings = await fetchOthers(snapshot.remotes, action === "pull" ? operation.remote : undefined,
					async item => canUse(item) ? http.post(endpoint, {action:"fetch", remote:item.name, url:item.url}, {timeout})
						: {success:false, message:sshDenied});
				if (warnings.length) message.warning({content:<div style={{whiteSpace:"pre-wrap"}}>部分远端抓取失败{"\n"}{warnings.join("\n")}</div>, duration:8});
				if (action === "fetchAll") {
					reload(); onRefresh();
					if (operation.setup) {changeTab("sync"); setUnverified(true); setNotice("请检查远端配置并为当前分支设置上游");}
					else if (!warnings.length) message.success(success);
					return;
				}
			}
			const res = await http.post<{id: string; authWarning?: string; authenticated?: boolean | null}>(cloning ? apiUrl("/git/clone") : endpoint,
				cloning ? {...body, credentials} : {action, remote, url: address, ...body, credentials}, {timeout});
			if (!res.success) {
				const label = new Map([["push", "推送"], ["pull", "拉取"], ["test", "测试连接"], ["checkPush", "预检推送"], ["fetch", "抓取"]]).get(action);
				const diverged = action === "pull" && /^(分支已分叉|没有共同历史)/.test(res.message);
				if (diverged || (action === "pull" && res.message?.startsWith("工作区内容与远端更新冲突")) ||
					res.message?.startsWith("GitHub 拒绝推送")) {
					setPending(undefined);
					setFailure({title: (label || "远端操作") + "失败", message: res.message,
						compare: diverged ? {head, ref:operation.confirm} : undefined});
				} else if (operation.url && label && /认证失败|SSH|主机指纹/.test(res.message)) {
					// Only retain the original target and guards. Never retain credentials for a retry.
					setRemote(operation.remote);
					setPending({action, body, success, url: operation.url, remote: operation.remote,
						label: "重试" + label + (action === "push" || action === "pull" ? " " + operation.confirm + " · " + head.slice(0, 8) : "")});
					setError(res.message); setTab("auth");
				} else if (tab) setError(res.message || "操作失败");
				else message.error(res.message || "操作失败");
				if (!cloning) reload();
				if (action === "pull") onRefresh();
				return;
			}
			if (res.result?.authWarning) message.warning("操作成功，但未能保存凭据，请在「服务端设置 → Git 凭据管理」中重试保存");
			if (cloning) {
				changeTab(""); onCloned(res.result.id);
				return;
			}
			if (action === "add") {
				setRemote(name.trim()); setBranch(""); setUrl(""); changeTab("sync");
			}
			if (pending && action === pending.action) setPending(undefined);
			if (action === "delete") setBranch("");
			const checking = action === "test" || action === "checkPush";
			let feedback = success;
			if (checking && res.result?.authenticated === true) feedback += "，已使用工具箱凭据";
			if (checking && res.result?.authenticated === false) {
				setUnverified(true);
				feedback += "，可能使用了匿名访问或系统认证，未验证工具箱凭据";
				if (credentials?.remember) feedback += "，本次输入未保存";
			}
			if (checking && credentials && !credentials.remember)
				feedback += "。本次输入仅用于此次检查，正式推送会重新匹配凭据";
			if (action === "checkPush") feedback += "。未发送提交，实际推送仍受远端规则限制。";
			if (tab) setNotice(feedback);
			else message.success(feedback);
			if (!checking || credentials?.remember) reload();
			if (!checking && !["selectAccount", "auth", "credentialSave", "credentialClear"].includes(action)) onRefresh();
		} finally { setBusy(""); onBusyChange(false); }
	};

	const manage: Manage = async (action, input, success) => {
		await submit(action, input, success);
		return undefined;
	};
	const dirtyAuth = !!snapshot && (auth.ssh !== snapshot.auth.ssh || auth.key !== snapshot.auth.key || auth.helper !== snapshot.auth.helper);
	const authenticate = (credentials?: Credentials) => retry ? submit(retry.action, retry.body, retry.success, credentials)
		: submit("test", {}, "远端可读", credentials);
	const checkPush = (credentials?: Credentials) => submit("checkPush", guard, `${confirm} 推送预检通过`, credentials);
	const settingsLink = <Link to="/server-settings#git-credentials" onClick={() => changeTab("")}>前往服务端设置管理 Git 凭据与 SSH 密钥</Link>;
	const cloning = tab === "clone";
	const sshClone = sshAddress(source.trim());
	const cloneReady = !!source.trim() && !!path.trim() && (!sshClone || (access.credentials && (newAuth.ssh !== "key" || !!newAuth.key)));
	const clone = (credentials?: Credentials, insecureConfirmed?: boolean) => submit("clone", {url: source, path, auth: access.credentials && sshClone ? newAuth : undefined, insecureConfirmed}, "", credentials);
	const cloneTab = <>
		<Form.Item label="仓库地址">
			<Input autoComplete="off" value={source} onChange={e => setSource(e.target.value)} placeholder="https://host/team/repo.git 或 git@host:team/repo.git"/>
		</Form.Item>
		<Form.Item label="服务端目标目录">
			<Input value={path} onChange={e => setPath(e.target.value)} placeholder="填写服务所在机器的绝对路径，父目录需存在，目标目录将新建"/>
		</Form.Item>
		{sshClone && !access.credentials && <Alert type="info" title={sshDenied}/>}
		{sshClone && access.credentials && <>
			<AuthOptions value={newAuth} onChange={setNewAuth}/>
			<Flex style={{marginBottom: 12}}>{settingsLink}</Flex>
		</>}
		{cloneReady && /^https?:\/\//.test(source.trim()) ? <CredentialsForm canSave={access.credentials} key={source.trim()} busy={busy} url={source.trim()} onRun={clone} label="克隆并打开"/>
			: <Flex justify="end" style={{marginTop: 16}}>
				<Button type="primary" loading={busy === "clone"} disabled={!cloneReady} onClick={() => clone()}>克隆并打开</Button>
			</Flex>}
	</>;
	const accountPicker = access.credentials && destination?.https && <RemoteAccountSelect info={destination.https} busy={busy}
		onSelect={selection => void submit("selectAccount", {selection}, "已更新此仓库的认证账号")}/>;
	const sync = snapshot && <Flex vertical gap={12}>
		<Flex wrap gap={8} align="center">
			<Text strong>{current || "分离 HEAD"}</Text>
			<Text type="secondary">上游 {upstream || "未设置"}</Text>
			{counts && <Tag color="blue">领先 {counts.ahead} · 落后 {counts.behind}</Tag>}
			<Button size="small" icon={<ReloadOutlined/>} onClick={reload}>刷新本地状态</Button>
		</Flex>
		{!snapshot.remotes.length ? <Alert type="info" title="仓库尚未配置远端"
			action={<Button onClick={() => changeTab("add")}>添加远端</Button>}/> : <>
			<Flex align="center" gap={8}>
				<Select style={{minWidth: 140}} value={remote} options={snapshot.remotes.map(item => ({value: item.name}))}
					onChange={value => {setRemote(value); setBranch(""); setNotice(""); setError("");}}/>
				{address ? <Text ellipsis={{tooltip: address}}>{address}</Text> : <Text type="danger">地址含凭据、多个目标或格式不受支持</Text>}
			</Flex>
			{accountPicker}
			<Flex wrap gap={8}>
				<Button disabled={!address || sshBlocked} loading={busy === "test"} onClick={() => submit("test", {}, "远端可读")}>测试连接</Button>
				<Button disabled={!!blocked} title={blocked || `模拟推送到 ${confirm}`} loading={busy === "checkPush"} onClick={() => checkPush()}>预检推送</Button>
				<Button disabled={!address || sshBlocked} loading={busy === "fetch"} onClick={() => submit("fetch", {}, "抓取完成")}>抓取</Button>
			</Flex>
			{sshBlocked && <Alert type="info" title={sshDenied}/>}
			{uncachedTarget && <Alert type="info" showIcon title={firstPushHint}/>}
			<Text type="secondary">计数和分支来自服务端缓存。抓取会更新缓存并清理已失效的远程分支引用。</Text>
			<Divider style={{margin: 0}}/>
			<Flex gap={8} align="center">
				<Select showSearch style={{flex: 1, minWidth: 0}} placeholder="选择远程分支，列表为空时请先抓取"
					value={selected?.branch} options={branches.map(item => ({value: item.branch, label: remote + "/" + item.branch}))}
					onChange={value => {setBranch(value); setLocal(value);}}/>
				<Popconfirm title={`删除远程分支 ${remote}/${branch}？`} description={`将从 ${address} 删除此分支。本地分支保留。`}
					okText="删除远程分支" okButtonProps={{danger: true}} cancelText="取消"
					onConfirm={() => submit("delete", {...selected, confirm: remote + "/" + branch}, "已删除远程分支")}>
					<Button danger disabled={!address || sshBlocked || !selected} loading={busy === "delete"}>删除远程分支</Button>
				</Popconfirm>
			</Flex>
			{selected && <>
				<Popconfirm title={`将 ${current} 的上游设为 ${remote}/${branch}？`} okText="确认" cancelText="取消"
					onConfirm={() => submit("track", {...selected, local: current}, "已更新当前分支的上游")}>
					<Button disabled={!address || !current || !head || upstream === remote + "/" + branch}>当前分支跟踪该远程分支</Button>
				</Popconfirm>
				<Space.Compact block>
					<Input value={local} onChange={e => setLocal(e.target.value)} placeholder="新本地分支名"/>
					<Button disabled={!address || !local.trim()} onClick={() => submit("track", {...selected, local, create: true}, "已新建跟踪分支，当前分支未切换")}>新建跟踪分支</Button>
				</Space.Compact>
			</>}
		</>}
	</Flex>;
	const remoteLabel = tracked ? upstream : remote;
	const toolbar = <>
		{snapshot && <GitTransfer key={JSON.stringify([current, head, upstream, snapshot.pushRemote, snapshot.remotes.map(r => [r.name,r.url])])}
			state={snapshot} busy={busy} locked={locked} canUse={canUse} submit={submit} pushMany={pushMany}
			openSettings={() => changeTab("sync")}/>}
		<Dropdown trigger={["click"]} placement="bottomRight" disabled={locked} menu={{
			items: [
				{key: "sync", icon: <BranchesOutlined/>, label: "管理远端与分支"},
				{key: "add", icon: <PlusOutlined/>, label: "添加远端"},
				{key: "auth", icon: <KeyOutlined/>, label: "连接认证"}
			],
			onClick: ({key}) => {
				changeTab(key);
			}
		}}>
			<Button type="text" className="git-remote-menu" icon={<CloudOutlined/>} loading={busy === "fetch"}
				aria-label={`远端 ${remoteLabel}`} title={`${remoteLabel} · ${upstream ? "抓取可更新本地计数" : "未设置上游"}`}>
				<span className="git-remote-name">{remoteLabel}</span><DownOutlined style={{fontSize: 10}}/>
			</Button>
		</Dropdown>
	</>;
	const panelError = error || (!cloning && readError);
	return <>
		{repoId && <div className="git-remote-bar">
			{readError && <Button type="text" title={readError} icon={<ReloadOutlined/>} onClick={reload}>重试读取远端</Button>}
			{!readError && !snapshot && <Spin size="small"/>}
			{snapshot && (snapshot.remotes.length ? toolbar : <>
				<span className="git-remote-empty" style={{color: token.colorTextSecondary}}><CloudOutlined/>未配置远端</span>
				<Button className="git-remote-add" disabled={locked} icon={<PlusOutlined/>} onClick={() => changeTab("add")}>添加远端</Button>
			</>)}
		</div>}
		<Modal title={failure?.title} open={!!failure} onCancel={() => setFailure(undefined)}
			footer={<Button type="primary" onClick={() => setFailure(undefined)}>知道了</Button>}>
			<div style={{whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "55vh", overflowY: "auto"}}>{failure?.message}</div>
			{failure?.compare && repoId && <BranchComparison repoId={repoId} worktree={worktree} from={failure.compare.head}
				to={snapshot?.branches.find(b => b.remote + "/" + b.branch === failure.compare?.ref)?.hash}/>}
		</Modal>
		<Modal destroyOnHidden title={cloning ? "克隆仓库" : "远端管理"} open={Boolean(tab)} width={610} footer={null}
			closable={!busy} mask={{closable: !busy}} keyboard={!busy} onCancel={() => changeTab("")}>
			{panelError && <Alert showIcon type="error" title={panelError} action={!error && !cloning && <Button onClick={() => {setError(""); reload();}}>重试读取</Button>}/>}
			{notice && <Alert showIcon type={unverified ? "info" : "success"} title={notice}/>}
			<Form layout="vertical" disabled={locked} component="div">
				<Tabs destroyOnHidden activeKey={tab} onChange={changeTab} items={cloning ? [
					{key: "clone", label: "克隆仓库", disabled: !!busy, children: tab === "clone" && cloneTab}
				] : [
					{key: "sync", label: "远端与分支", disabled: !!busy, children: sync || (!panelError && <Spin/>)},
					{key: "add", label: "添加远端", disabled: !!busy, children: <>
						<Form.Item label="远端名称"><Input value={name} onChange={e => setName(e.target.value)}/></Form.Item>
						<Form.Item label="地址（不含密码或令牌）"><Input autoComplete="off" value={url} onChange={e => setUrl(e.target.value)} placeholder="HTTPS 或 SSH 地址"/></Form.Item>
						<Button type="primary" disabled={!name.trim() || !url.trim()} loading={busy === "add"}
							onClick={() => submit("add", {remote: name, url}, "已添加远端，请抓取分支")}>添加远端</Button>
					</>},
					{key: "auth", label: "连接认证", disabled: !!busy, children: tab === "auth" && <>
						{address && <Flex align="center" gap={8} style={{marginBottom: 12}}>
							<Tag>{remote}</Tag><Text ellipsis={{tooltip: address}}>{address}</Text>
							{access.credentials && destination?.saved && <Tag color="green">仓库凭据</Tag>}
						</Flex>}
						{accountPicker && <div style={{marginBottom: 12}}>{accountPicker}</div>}
						{address && /^https?:\/\//.test(address) &&
							<CredentialsForm canSave={access.credentials} manage={access.credentials ? manage : undefined} key={JSON.stringify([remote, address])} url={address} busy={busy}
								label={retry?.label ?? "测试连接"} onRun={authenticate}
								onCheckPush={!blocked && !retry ? checkPush : undefined}/>}
						{sshBlocked && <Alert type="info" title={sshDenied}/>}
						{access.credentials && address && sshAddress(address) &&
							<Button type="primary" disabled={dirtyAuth} onClick={() => authenticate()}>{retry?.label ?? "测试连接"}</Button>}
						{access.credentials && snapshot && <>
							<Divider style={{marginBlock: 12}}/>
							<AuthOptions value={auth} onChange={setAuth} systemHelper={snapshot.systemHelper}/>
							<Flex style={{marginTop: 12}} gap={10} align="center" wrap>
								<Button disabled={!dirtyAuth || (auth.ssh === "key" && !auth.key)} loading={busy === "auth"}
									onClick={() => submit("auth", {auth}, "已保存此仓库的认证方式")}>保存认证方式</Button>
								{settingsLink}
							</Flex>
						</>}
					</>}
				]}/>
			</Form>
		</Modal>
	</>;
}
