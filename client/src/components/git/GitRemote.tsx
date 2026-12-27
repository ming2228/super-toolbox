import {useEffect, useImperativeHandle, useRef, useState, type Ref} from "react";
import {Alert, Button, Dropdown, Flex, Form, Input, Modal, Spin, message} from "antd";
import {CloudOutlined, DownOutlined, KeyOutlined, ReloadOutlined} from "@ant-design/icons";
import GitTransfer from "./GitTransfer.tsx";
import {fetchRemotes, promptQueue, transferBody, type Target} from "./gitTransfer.ts";
import {sharedPushState} from "./gitRefresh.ts";
import type {BranchSnapshot} from "./gitBranchPicker.ts";
import BranchComparison from "./BranchComparison.tsx";
import gitApi, {type GitAccess} from "../../http/git.ts";
import http from "../../http/defaultInstance.ts";
import {CredentialDialog, type CredentialPrompt} from "./GitAuth.tsx";
import {AddressInput, RemoteManager, sshDenied, type RemoteState} from "./RemoteManager.tsx";
import {authenticatedOperation, authFeedback, httpRisk, sshAddress, webAddress, withAuthentication, type CredentialChoice, type Operation} from "./gitRemoteAuth.ts";
import {useKeepAliveActive} from "../../layout/keepAliveActive";
import "./GitRemote.css";

export type GitRemoteHandle = {submit: (action: string, body: object, success: string) => Promise<boolean>};
type Props = {
	ref?: Ref<GitRemoteHandle>;
	onOpenCredentials: () => void; onOpenBranches: () => void;
	snapshot?: RemoteSnapshot;
	onBranches: (state: RemoteSnapshot | undefined) => void;
	access: GitAccess;
	repoId: string | null; worktree?: string; disabled: boolean; revision: number;
	onRefresh: () => void; onCloned: (id: string) => void;
	cloneRequested: boolean; onCloneHandled: () => void; onBusyChange: (busy: boolean) => void;
};
type Snapshot = RemoteState & Pick<BranchSnapshot, "tracking"> & {unpushedHashes?: string[]; pushNotice?: string};
export type RemoteSnapshot = Snapshot & {repoId: string; worktree?: string; pending?: ReadonlySet<string>};
const labels: Record<string, string> = {
	clone:"克隆", push:"推送", pull:"拉取", test:"测试连接", checkPush:"预检推送", fetch:"抓取",
	delete:"删除远程分支", add:"添加远端", edit:"修改远端"
};

export default function GitRemote(props: Props) {
	// Reset pending confirmations and form data whenever the user switches worktrees.
	return <RemotePanel key={JSON.stringify([props.repoId, props.worktree, props.access.credentials, props.access.system])} {...props}/>;
}

function RemotePanel({ref, snapshot, onOpenCredentials, onOpenBranches, onBranches, access, repoId, worktree, disabled,
	revision, onRefresh, onCloned, cloneRequested, onCloneHandled, onBusyChange}: Props) {
	const visible = useKeepAliveActive();
	const [panel, setPanel] = useState<"manage" | "clone">();
	const [failure, setFailure] = useState<{title: string; message: string; compare?: {head:string; ref:string}}>();
	const [busy, setBusy] = useState("");
	const [refresh, setRefresh] = useState(0);
	const [readError, setReadError] = useState("");
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [source, setSource] = useState("");
	const [path, setPath] = useState("");
	const [prompt, setPrompt] = useState<CredentialPrompt & {id:number}>();
	const [enqueue] = useState(() => promptQueue());
	const promptId = useRef(0);
	const resolver = useRef<(choice?: CredentialChoice) => void>(undefined);
	const mounted = useRef(true);
	const endpoint = repoId ? gitApi.remoteUrl(repoId, worktree) : "";
	const reload = () => setRefresh(n => n + 1);
	const clear = () => {setError(""); setNotice("");};
	const close = () => {setPanel(undefined); setSource(""); setPath(""); clear();};

	useEffect(() => {
		mounted.current = true;
		return () => {mounted.current = false; resolver.current?.();};
	}, []);
	useEffect(() => {
		if (!cloneRequested) return;
		setPanel("clone"); clear(); onCloneHandled();
	}, [cloneRequested, onCloneHandled]);

	useEffect(() => {
		if (!endpoint || !repoId || !visible) return;
		let active = true;
		setReadError("");
		void http.get<Snapshot>(endpoint).then(res => {
			if (!active) return;
			if (!res.success || !res.result) {
				setReadError(res.message || "读取远端状态失败");
				onBranches(undefined);
				return;
			}
			onBranches(sharedPushState({...res.result, repoId, worktree, tracking:res.result.tracking ?? []}));
		});
		return () => {active = false;};
	}, [endpoint, revision, refresh, visible, repoId, worktree, onBranches]);

	const locked = disabled || !!busy;
	const canUse = (item: {url: string | null}) => !!item.url && (!sshAddress(item.url) || access.credentials);
	const execute = async (action: string, body: Operation, editAuth = false) => {
		if (!mounted.current) return;
		const url = body.newUrl ?? body.url ?? "";
		const network = labels[action] && (webAddress(url) || sshAddress(url));
		if (!network) return gitApi.runRemote(endpoint, action, body);
		const insecure = url.startsWith("http://");
		if (insecure && !panel) message.warning(httpRisk);
		const operation = authenticatedOperation(action, body, (kind, payload) => gitApi.runRemote(endpoint, kind, payload));
		const result = await withAuthentication(
			operation.send,
			failure => enqueue(() => new Promise<CredentialChoice | undefined>(resolve => {
				if (!mounted.current) return resolve(undefined);
				const target = operation.currentUrl();
				const remote = snapshot?.remotes.find(r => r.name === body.remote && r.url === target);
				resolver.current = resolve;
				setPrompt({id:++promptId.current, url:target, remote:body.confirm || body.remote, label:labels[action], retry:failure?.code === 422,
					changesRemote:operation.changesRemote, head:body.head,
					reason:failure?.message, info:remote?.https, bound:remote?.auth,
					fallback:action !== "clone" && snapshot?.hasAuth ? snapshot.auth : undefined});
			})), editAuth);
		if (url !== operation.currentUrl() && operation.changesRemote) message.info("已验证并修改远端地址：" + operation.currentUrl());
		if (action === "clone") setSource(operation.currentUrl());
		if (result?.success) {
			const feedback = authFeedback(result.result);
			if (feedback) message.open({
				type:feedback.warning ? "warning" : "success", duration:feedback.warning ? 8 : 4,
				content:(body.remote ? body.remote + " · " : "") + feedback.text
			});
		}
		return result;
	};
	const pushMany = async (targets: Target[], report: (ref: string, result: {success: boolean; message: string}) => void) => {
		if (locked || !snapshot) return;
		setBusy("push"); onBusyChange(true);
		try {
			for (const item of targets) {
				const result = await execute("push", transferBody(snapshot, item, true));
				report(item.ref, {success:!!result?.success, message:result?.message || "已取消本次推送"});
			}
		} finally {
			reload(); onRefresh(); setBusy(""); onBusyChange(false);
		}
	};
	const submit = async (action: string, body: object, success: string, editAuth = false) => {
		if (locked || (!endpoint && action !== "clone")) return false;
		const operation: Operation = body;
		const url = operation.newUrl ?? operation.url ?? "";
		if (/^https?:\/\/[^/]*@|^ssh:\/\/[^/]*:[^/]*@|[?#]|-----BEGIN .*PRIVATE KEY-----/i.test(url)) {
			setError("请移除地址中的登录信息、令牌或查询参数");
			return false;
		}
		setBusy(action); clear(); onBusyChange(true);
		try {
			const cloning = action === "clone";
			let merge: Operation & {fetched: string} | undefined;
			if (action === "pull" || action === "fetchAll") {
				if (!snapshot) return false;
				const {warnings, target} = await fetchRemotes(snapshot.remotes, action === "pull" ? operation.remote : undefined,
					(item, selected) => canUse(item) ? execute("fetch", selected
						? {...operation, pullTarget:true}
						: {remote:item.name, url:item.url}) : Promise.resolve({success:false, message:sshDenied}));
				if (!mounted.current) return false;
				if (warnings.length) message.warning({content:<div style={{whiteSpace:"pre-wrap"}}>部分远端抓取失败{"\n"}{warnings.join("\n")}</div>, duration:8});
				if (action === "fetchAll") {
					if (operation.setup) onOpenBranches();
					else if (!warnings.length) message.success(success);
					return !warnings.length;
				}
				if (!target?.success || !target.result?.fetched || !target.result.url) {
					message.error(target?.message || "未取得目标分支，请刷新后重试");
					return false;
				}
				merge = {...operation, url:target.result.url, fetched:target.result.fetched};
			}
			const res = merge ? await gitApi.runRemote(endpoint, "mergeFetched", merge) : await execute(action, operation, editAuth);
			if (!res) return false;
			if (!res.success) {
				const diverged = action === "pull" && /^(分支已分叉|没有共同历史)/.test(res.message);
				if (diverged || (action === "pull" && res.message?.startsWith("工作区内容与远端更新冲突")) ||
					res.message?.startsWith("GitHub 拒绝推送")) {
					setFailure({title:(labels[action] || "远端操作") + "失败", message:res.message,
						compare:diverged && operation.confirm && snapshot ? {head:snapshot.head, ref:operation.confirm} : undefined});
				} else if (panel) setError(res.message || "操作失败");
				else message.error(res.message || "操作失败");
				return false;
			}
			if (cloning) {
				close(); onCloned(res.result.id);
				return true;
			}
			let feedback = success;
			if (!res.result?.authStatus && !res.result?.authWarning) {
				if (res.result?.authenticated === true) feedback += "，已验证凭证";
				if (res.result?.authenticated === false) feedback += "。本次通过匿名或系统认证访问，未验证输入的凭证。";
			}
			if (action === "checkPush") feedback += "。未发送提交，实际推送仍受远端规则限制。";
			if (panel) setNotice(feedback);
			else message.success(feedback);
			return true;
		} finally {
			setBusy(""); onBusyChange(false);
			if (action !== "clone") {
				reload();
				if (!["test","checkPush"].includes(action)) onRefresh();
			}
		}
	};
	useImperativeHandle(ref, () => ({submit}));

	const cloning = panel === "clone";
	const cloneBlocked = sshAddress(source.trim()) && !access.credentials;
	const remoteLabel = snapshot?.upstream || snapshot?.remotes[0]?.name || (repoId ? "未配置远端" : "远端");
	const panelError = error || (!cloning && readError);
	return <>
		<div className="git-remote-bar">
			{repoId && readError && <Button type="text" title={readError} icon={<ReloadOutlined/>} onClick={reload}>重试读取远端</Button>}
			{repoId && !readError && !snapshot && <Spin size="small"/>}
			{!!snapshot?.remotes.length && <GitTransfer key={JSON.stringify([snapshot.current, snapshot.head, snapshot.upstream,
				snapshot.pushRemote, snapshot.remotes.map(r => [r.name,r.url])])}
				state={snapshot} busy={busy} locked={locked} canUse={canUse} submit={submit} pushMany={pushMany}
				openSettings={onOpenBranches}/>}
			<Dropdown trigger={["click"]} placement="bottomRight" disabled={!!busy} menu={{items:[
				{key:"manage", icon:<CloudOutlined/>, label:"远端管理", disabled:locked || !snapshot, onClick:() => {clear(); setPanel("manage");}},
				{key:"credentials", icon:<KeyOutlined/>, label:"凭证管理", disabled:!access.credentials, onClick:onOpenCredentials}
			]}}>
				<Button type="text" className="git-remote-menu" icon={<CloudOutlined/>} loading={busy === "fetch"}
					aria-label={"远端 " + remoteLabel} title={remoteLabel}>
					<span className="git-remote-name">{remoteLabel}</span><DownOutlined style={{fontSize:10}}/>
				</Button>
			</Dropdown>
		</div>
		<Modal title={failure?.title} open={!!failure} onCancel={() => setFailure(undefined)}
			footer={<Button type="primary" onClick={() => setFailure(undefined)}>知道了</Button>}>
			<div style={{whiteSpace:"pre-wrap", overflowWrap:"anywhere", maxHeight:"55vh", overflowY:"auto"}}>{failure?.message}</div>
			{failure?.compare && repoId && <BranchComparison repoId={repoId} worktree={worktree} from={failure.compare.head}
				to={snapshot?.branches.find(b => b.remote + "/" + b.branch === failure.compare?.ref)?.hash}/>}
		</Modal>
		<Modal destroyOnHidden title={cloning ? "克隆仓库" : "远端管理"} open={!!panel} width={610} footer={null}
			closable={!busy} mask={{closable:!busy}} keyboard={!busy} onCancel={close}>
			<Flex vertical gap={12}>
				{panelError && <Alert showIcon type="error" title={panelError} action={!error && !cloning && <Button onClick={reload}>重试读取</Button>}/>}
				{notice && <Alert showIcon type="success" title={notice}/>}
				<Form layout="vertical" disabled={locked} component="div">
					{cloning ? <>
						<Form.Item label="仓库地址">
							<AddressInput value={source} change={value => {clear(); setSource(value);}}/>
						</Form.Item>
						<Form.Item label="服务端目标目录">
							<Input value={path} onChange={e => setPath(e.target.value)} placeholder="填写服务所在机器的绝对路径，父目录需存在，目标目录将新建"/>
						</Form.Item>
						{cloneBlocked && <Alert type="warning" title={sshDenied}/>}
						<Flex justify="end">
							<Button type="primary" loading={busy === "clone"} disabled={locked || !source.trim() || !path.trim() || cloneBlocked}
								onClick={() => submit("clone", {url:source.trim(), path:path.trim()}, "")}>克隆并打开</Button>
						</Flex>
					</> : snapshot && <RemoteManager state={snapshot} busy={busy} canSave={access.credentials} submit={submit} clear={clear}/>}
				</Form>
			</Flex>
		</Modal>
		{prompt && <CredentialDialog key={prompt.id} prompt={prompt} canSave={access.credentials} finish={choice => {
			const resolve = resolver.current;
			resolver.current = undefined; setPrompt(undefined); resolve?.(choice);
		}}/>}
	</>;
}
