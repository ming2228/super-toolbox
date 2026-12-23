import {useEffect, useState} from "react";
import {Alert, Button, Divider, Dropdown, Flex, Form, Input, Modal, Popconfirm, Select, Space, Spin, Tabs, Tag, Typography, message, theme} from "antd";
import {ArrowDownOutlined, ArrowUpOutlined, BranchesOutlined, CloudDownloadOutlined, CloudOutlined, DownOutlined, KeyOutlined, PlusOutlined, ReloadOutlined} from "@ant-design/icons";
import http from "../../http/defaultInstance.ts";
import {apiUrl} from "../../http/apiBase.ts";
import "./GitRemote.css";

type Props = {
	repoId: string | null; worktree?: string; disabled: boolean; revision: number;
	onRefresh: () => void; onCloned: (id: string) => void;
	cloneRequested: boolean; onCloneHandled: () => void; onBusyChange: (busy: boolean) => void;
};
type Auth = {ssh: string; helper: string};
type RemoteBranch = {remote: string; branch: string; hash: string};
type Snapshot = {
	current: string; head: string; upstream: string; counts: {ahead: number; behind: number} | null;
	branches: RemoteBranch[]; remotes: {name: string; url: string | null}[]; auth: Auth; systemHelper: string;
};
const initialAuth = {ssh: "agent", helper: "system"};
const {Text} = Typography;
const timeout = 150_000;

function AuthOptions({value, onChange, systemHelper}: {
	value: Auth; onChange: (value: Auth) => void; systemHelper?: string;
}) {
	return <>
		<Form.Item label="SSH 身份">
			<Select value={value.ssh} onChange={ssh => onChange({...value, ssh})} options={[
				{value: "agent", label: "优先使用 SSH Agent（不自动查找默认密钥文件）"},
				{value: "system", label: "使用系统 OpenSSH 配置与默认身份"}
			]}/>
		</Form.Item>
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
		<Text type="secondary">请先在终端验证 SSH 主机指纹并加载身份，或在系统凭据管理器中登录。工具只保存本仓库的认证方式，不接收密码、令牌或私钥。</Text>
	</>;
}

export default function GitRemote(props: Props) {
	// Reset pending confirmations and form data whenever the user switches worktrees.
	return <RemotePanel key={JSON.stringify([props.repoId, props.worktree])} {...props}/>;
}

function RemotePanel({repoId, worktree, disabled, revision, onRefresh, onCloned, cloneRequested, onCloneHandled, onBusyChange}: Props) {
	const {token} = theme.useToken();
	const [tab, setTab] = useState("");
	const [snapshot, setSnapshot] = useState<Snapshot>();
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
		if (!endpoint) return;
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
	}, [endpoint, revision, refresh]);

	const current = snapshot?.current || "";
	const head = snapshot?.head || "";
	const counts = snapshot?.counts;
	const upstream = snapshot?.upstream || "";
	// Inspecting another remote in the dialog must never redirect a toolbar push.
	const tracked = snapshot?.remotes.find(item => upstream.startsWith(item.name + "/"))?.name;
	const remote = (tab === "sync" && selectedRemote) || tracked || selectedRemote || snapshot?.remotes[0]?.name || "";
	const address = snapshot?.remotes.find(item => item.name === remote)?.url;
	const branches = snapshot?.branches.filter(item => item.remote === remote) ?? [];
	const selected = branches.find(item => item.branch === branch);
	const target = upstream ? upstream.startsWith(remote + "/") ? upstream.slice(remote.length + 1) : "" : current;
	const blocked = !address ? "请检查远端地址" : !current ? "请先检出本地分支" :
		!head ? "请先创建提交" : !target ? "请先设置对应的上游分支" : "";
	const locked = disabled || Boolean(busy);
	const guard = {current, head, branch: target};
	const confirm = remote + "/" + target;
	const changeTab = (key: string) => {
		setTab(key); setNotice(""); setError("");
		if (!key) {
			setSource(""); setUrl(""); setPath(""); setNewAuth(initialAuth);
			if (tracked) { setRemote(""); setBranch(""); }
		}
	};
	const submit = async (action: string, body: object, success: string) => {
		if (locked) return;
		const input = (action === "clone" ? source : action === "add" ? url : "").trim();
		if (/^https?:\/\/[^/]*@|^ssh:\/\/[^/]*:[^/]*@|[?#]|-----BEGIN .*PRIVATE KEY-----/i.test(input)) {
			setError("请移除地址中的用户名密码、令牌或查询参数，改用 SSH 或系统凭据管理器");
			return;
		}
		setBusy(action); setError(""); setNotice(""); onBusyChange(true);
		try {
			const cloning = action === "clone";
			const res = await http.post<{id: string}>(cloning ? apiUrl("/git/clone") : endpoint,
				cloning ? body : {action, remote, url: address, ...body}, {timeout});
			if (!res.success) {
				if (tab) setError(res.message || "操作失败");
				else message.error(res.message || "操作失败");
				if (!cloning) reload();
				return;
			}
			if (cloning) {
				changeTab(""); onCloned(res.result.id);
				return;
			}
			if (action === "add") {
				setRemote(name.trim()); setBranch(""); setUrl(""); changeTab("sync");
			}
			if (action === "delete") setBranch("");
			if (tab) setNotice(success);
			else message.success(success);
			if (action !== "test") { reload(); onRefresh(); }
		} finally { setBusy(""); onBusyChange(false); }
	};

	const cloneTab = <>
		<Form.Item label="仓库地址">
			<Input autoComplete="off" value={source} onChange={e => setSource(e.target.value)} placeholder="https://host/team/repo.git 或 git@host:team/repo.git"/>
		</Form.Item>
		<Form.Item label="本机目标目录">
			<Input value={path} onChange={e => setPath(e.target.value)} placeholder="填写完整绝对路径，父目录需存在，目标目录将新建"/>
		</Form.Item>
		<AuthOptions value={newAuth} onChange={setNewAuth}/>
		<Flex justify="end" style={{marginTop: 16}}>
			<Button type="primary" loading={busy === "clone"} disabled={!source.trim() || !path.trim()}
				onClick={() => submit("clone", {url: source, path, auth: newAuth}, "")}>克隆并打开</Button>
		</Flex>
	</>;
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
			<Flex wrap gap={8}>
				<Button disabled={!address} loading={busy === "test"} onClick={() => submit("test", {}, "已验证远端读取权限")}>测试连接</Button>
				<Button disabled={!address} loading={busy === "fetch"} onClick={() => submit("fetch", {}, "抓取完成")}>抓取</Button>
			</Flex>
			<Text type="secondary">计数和分支来自本地缓存。抓取会更新缓存并清理已失效的远程分支引用。</Text>
			<Divider style={{margin: 0}}/>
			<Flex gap={8} align="center">
				<Select showSearch style={{flex: 1, minWidth: 0}} placeholder="选择远程分支，列表为空时请先抓取"
					value={selected?.branch} options={branches.map(item => ({value: item.branch, label: remote + "/" + item.branch}))}
					onChange={value => {setBranch(value); setLocal(value);}}/>
				<Popconfirm title={`删除远程分支 ${remote}/${branch}？`} description={`将从 ${address} 删除此分支。本地分支保留。`}
					okText="删除远程分支" okButtonProps={{danger: true}} cancelText="取消"
					onConfirm={() => submit("delete", {...selected, confirm: remote + "/" + branch}, "已删除远程分支")}>
					<Button danger disabled={!address || !selected} loading={busy === "delete"}>删除远程分支</Button>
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
	const counter = (value: number) => <span className="git-remote-count" style={value ?
		{color: token.colorPrimaryText, background: token.colorPrimaryBg} : {color: token.colorTextSecondary}}>
		{value > 999 ? "999+" : value}
	</span>;
	const pullHint = blocked || (!upstream ? "请先设置上游分支" :
		`从 ${upstream} 拉取（仅快进）${counts ? `，落后 ${counts.behind} 个提交` : ""}`);
	const pushHint = blocked || `推送到 ${confirm}${counts ? `，领先 ${counts.ahead} 个提交` : ""}`;
	const remoteLabel = tracked ? upstream : remote;
	const toolbar = <>
		<Button className="git-remote-pull" icon={<ArrowDownOutlined/>} title={pullHint} aria-label="拉取" aria-description={pullHint}
			disabled={locked || !!blocked || !upstream} loading={busy === "pull"}
			onClick={() => submit("pull", guard, "已快进或当前分支已是最新")}>
			<span className="git-remote-action">拉取</span>{counts && counter(counts.behind)}
		</Button>
		<Popconfirm key={JSON.stringify([current, head, confirm, address])} disabled={locked || !!blocked} placement="bottomRight"
			styles={{root: {maxWidth: "min(420px, 95vw)", overflowWrap: "anywhere"}}}
			title={`推送 ${current} 到 ${confirm}？`} description={<div style={{overflowWrap: "anywhere"}}>
				{address}<br/>本地提交 {head.slice(0, 10)}{!upstream && "，推送后设置上游"}。
			</div>} okText="确认推送" cancelText="取消" onConfirm={() => submit("push", {...guard, confirm}, "推送完成")}>
			<Button className="git-remote-push" icon={<ArrowUpOutlined/>} title={pushHint} aria-label="推送" aria-description={pushHint}
				disabled={locked || !!blocked} loading={busy === "push"}>
				<span className="git-remote-action">推送</span>{counts && counter(counts.ahead)}
			</Button>
		</Popconfirm>
		<Dropdown trigger={["click"]} placement="bottomRight" disabled={locked} menu={{
			items: [
				{key: "fetch", icon: <CloudDownloadOutlined/>, label: "抓取", disabled: !address, title: "更新本地计数并清理已失效的远程分支引用"},
				{type: "divider"},
				{key: "sync", icon: <BranchesOutlined/>, label: "管理远端与分支"},
				{key: "add", icon: <PlusOutlined/>, label: "添加远端"},
				{key: "auth", icon: <KeyOutlined/>, label: "SSH 与凭据"}
			],
			onClick: ({key}) => {
				if (key === "fetch") void submit("fetch", {}, "抓取完成");
				else changeTab(key);
			}
		}}>
			<Button type="text" className="git-remote-menu" icon={<CloudOutlined/>} loading={busy === "fetch"}
				aria-label={`远端 ${remoteLabel}`} title={`${remoteLabel} · ${upstream ? "抓取可更新本地计数" : "未设置上游"}`}>
				<span className="git-remote-name">{remoteLabel}</span><DownOutlined style={{fontSize: 10}}/>
			</Button>
		</Dropdown>
	</>;
	const panelError = error || (tab !== "clone" && readError);
	return <>
		{repoId && <div className="git-remote-bar">
			{readError && <Button type="text" title={readError} icon={<ReloadOutlined/>} onClick={reload}>重试读取远端</Button>}
			{!readError && !snapshot && <Spin size="small"/>}
			{snapshot && (snapshot.remotes.length ? toolbar : <>
				<span className="git-remote-empty" style={{color: token.colorTextSecondary}}><CloudOutlined/>未配置远端</span>
				<Button className="git-remote-add" disabled={locked} icon={<PlusOutlined/>} onClick={() => changeTab("add")}>添加远端</Button>
			</>)}
		</div>}
		<Modal title={tab === "clone" ? "克隆仓库" : "远端管理"} open={Boolean(tab)} width={610} footer={null}
			closable={!busy} mask={{closable: !busy}} keyboard={!busy} onCancel={() => changeTab("")}>
			{panelError && <Alert showIcon type="error" title={panelError} action={tab !== "clone" && <Button onClick={() => {setError(""); reload();}}>重试读取</Button>}/>}
			{notice && <Alert showIcon type="success" title={notice}/>}
			<Form layout="vertical" disabled={locked} component="div">
				{tab === "clone" ? cloneTab : <Tabs activeKey={tab} onChange={changeTab} items={[
					{key: "sync", label: "远端与分支", disabled: !!busy, children: sync || (!panelError && <Spin/>)},
					{key: "add", label: "添加远端", disabled: !!busy, children: <>
						<Form.Item label="远端名称"><Input value={name} onChange={e => setName(e.target.value)}/></Form.Item>
						<Form.Item label="地址（不含密码或令牌）"><Input autoComplete="off" value={url} onChange={e => setUrl(e.target.value)} placeholder="HTTPS 或 SSH 地址"/></Form.Item>
						<Button type="primary" disabled={!name.trim() || !url.trim()} loading={busy === "add"}
							onClick={() => submit("add", {remote: name, url}, "已添加远端，请抓取分支")}>添加远端</Button>
					</>},
					{key: "auth", label: "SSH 与凭据", disabled: !!busy, children: <>
						<AuthOptions value={auth} onChange={setAuth} systemHelper={snapshot?.systemHelper}/>
						<Flex justify="end" style={{marginTop: 16}}>
							<Button type="primary" loading={busy === "auth"} onClick={() => submit("auth", {auth}, "已保存此仓库的认证方式")}>保存认证方式</Button>
						</Flex>
					</>}
				]}/>}
			</Form>
		</Modal>
	</>;
}
