import {useEffect, useState} from "react";
import {Alert, App, Button, Checkbox, Flex, Input, Modal, Select, Spin, Typography, message} from "antd";
import defaultInstance from "../../http/defaultInstance.ts";
import {apiUrl} from "../../http/apiBase.ts";
import {deletionTarget, type BranchSnapshot} from "./gitBranchPicker.ts";
import gitApi, {type GitBranchList} from "../../http/git.ts";

type Props = {
	repoId: string | null;
	worktree?: string;
	onRefresh: () => void;
	disabled: boolean;
	requested?: GitAction;
	initialSource?: string;
	remoteData?: BranchSnapshot;
	commitHash?: string;
	onHandled: () => void;
	cherryPick?: GitBranchList["cherryPick"];
};

type Snapshot = Pick<GitBranchList, "current" | "head" | "cherryPick"> & {
	selection?: {version: string; files: {path: string; staged: boolean}[]};
	branches: {name: string; hash: string}[];
	duplicate?: {index: number; hash: string; subject: string; count: number};
	duplicateUnavailable?: boolean;
};

const labels = {
	"branches/create": "创建分支",
	"branches/rename": "重命名分支",
	"branches/delete": "删除分支",
	"stash/push": "保存到 Stash",
	"cherry-pick": "Cherry-pick",
	"cherry-pick/continue": "继续 Cherry-pick",
	"cherry-pick/abort": "中止 Cherry-pick"
};
type Action = keyof typeof labels;
export type GitAction = Exclude<Action, `cherry-pick${string}`>;

export default function GitOperations(props: Props) {
	// Keep drafts, guards and pending requests scoped to the selected repository and worktree.
	return props.repoId ? <Operations key={JSON.stringify([props.repoId, props.worktree])} {...props} repoId={props.repoId}/> : null;
}

function Operations({repoId, worktree, disabled, requested, initialSource, remoteData, onRefresh, onHandled, commitHash, cherryPick}: Props & {repoId: string}) {
	const {modal} = App.useApp();
	const [deleteTarget, setDeleteTarget] = useState<ReturnType<typeof deletionTarget>>();
	const [active, setActive] = useState<Action>();
	const [snapshot, setSnapshot] = useState<Snapshot>();
	const [error, setError] = useState("");
	const [source, setSource] = useState<string>();
	const [input, setInput] = useState("");
	const [busy, setBusy] = useState(false);
	const action = commitHash ? "cherry-pick" : requested ?? active;
	const pick = cherryPick;
	const base = apiUrl("/git/repos/" + encodeURIComponent(repoId) + "/");
	const query = worktree ? "?worktree=" + encodeURIComponent(worktree) : "";


	useEffect(() => {
		setSnapshot(undefined);
		setInput("");
		setSource(undefined);
		setDeleteTarget(undefined);
		setError("");
		if (!action) return;
		let current = true;
		const needsSelection = action === "stash/push" || action.startsWith("cherry-pick/");
		void defaultInstance.get<Snapshot>(base + "operations", {...(worktree ? {worktree} : {}), ...(needsSelection ? {selection: 1} : {})}).then(res => {
			if (!current) return;
			if (!res.success) return setError(res.message);
			const state = res.result;
			if (!state.current || !state.head) return setError("请先检出有提交的本地分支");
			if (action.startsWith("cherry-pick/") !== Boolean(state.cherryPick)) return setError("Cherry-pick 状态已变化，请刷新后重试");
			if (action === "branches/create") setSource(state.current);
			if (action === "branches/rename") setSource(initialSource ?? state.current);
			if (action === "branches/delete") setSource(initialSource);
			setSnapshot(state);
		});
		return () => {current = false;};
	}, [base, query, action, commitHash, initialSource]);

	const needsBranch = action?.startsWith("branches/");
	const needsName = action === "branches/create" || action === "branches/rename";
	const selected = snapshot?.branches.find(ref => ref.name === source);
	const duplicate = action === "stash/push" && snapshot?.duplicate;
	const affected = snapshot?.selection?.files.filter(file => action === "stash/push" || file.staged || snapshot.cherryPick?.conflicts.includes(file.path));
	const deleting = action === "branches/delete";
	const target = deleting ? deletionTarget(remoteData, source) : undefined;
	const canRun = action && snapshot && !disabled && !busy && (!needsBranch || selected) &&
		(!deleting || (snapshot.branches.length > 1 && selected?.name !== snapshot.current)) &&
		(action !== "stash/push" || !!affected?.length) && (!needsName || input.trim()) &&
		(action !== "cherry-pick/continue" || !snapshot.cherryPick?.conflicts.length);

	function close() {
		setActive(undefined);
		onHandled();
	}

	async function submit() {
		if (!canRun || !action || !snapshot) return;
		setBusy(true);
		const result = await defaultInstance.post<{status: "ok" | "conflicts" | "paused"}>(base + action + query, {
			branch: snapshot.current,
			version: snapshot.selection?.version,
			head: snapshot.head,
			source: selected?.name,
			sourceHead: selected?.hash,
			expectedUpstream: deleting && deleteTarget ? deleteTarget.remote + "/" + deleteTarget.branch : undefined,
			name: needsName ? input.trim() : undefined,
			message: action === "stash/push" ? input : undefined,
			hash: commitHash,
			commit: snapshot.cherryPick?.commit
		});
		if (!result.success) {
			setBusy(false);
			setError(result.message);
			onRefresh();
			return;
		}
		if (deleting && deleteTarget) {
			const ref = deleteTarget.remote + "/" + deleteTarget.branch;
			const remote = await gitApi.deleteRemoteBranch(repoId, deleteTarget, worktree);
			if (!remote.success) {
				modal.warning({title: "本地分支 " + source + " 已删除，但远程分支 " + ref + " 删除失败",
					content: <div style={{whiteSpace:"pre-wrap", overflowWrap:"anywhere"}}>{remote.message}</div>});
			} else message.success("已删除本地分支 " + source + " 和远程分支 " + ref);
		} else if (result.result.status === "conflicts") message.warning("Cherry-pick 遇到冲突，请在工作区处理并保存后继续");
		else if (result.result.status === "paused") message.warning("Cherry-pick 已暂停。检查暂存的修改后继续，若没有改动请中止。");
		else message.success(labels[action] + "成功");
		setBusy(false);
		close();
		onRefresh();
	}

	return <>
		{pick ? <>
			<Button disabled={disabled || !!pick.conflicts.length} onClick={() => setActive("cherry-pick/continue")}>继续 Cherry-pick</Button>
			<Button danger disabled={disabled} onClick={() => setActive("cherry-pick/abort")}>中止 Cherry-pick</Button>
		</> : null}
		<Modal open={!!action} title={action && labels[action]} okText={duplicate ? "仍然保存" : action && labels[action]} cancelText="取消"
			confirmLoading={busy} closable={!busy} cancelButtonProps={{disabled: busy}}
			okButtonProps={{disabled: !canRun, danger: action === "branches/delete" || action === "cherry-pick/abort"}}
			onCancel={() => {if (!busy) close();}} onOk={() => void submit()}>
			<Flex vertical gap={12} style={{marginBlock: 16}}>
				{!snapshot && !error && <Spin/>}
				{snapshot && <>
					<Typography.Text>当前分支 <strong>{snapshot.current}</strong> <Typography.Text code>{snapshot.head?.slice(0, 10)}</Typography.Text></Typography.Text>
					{needsBranch && <>
						<span>{action === "branches/create" ? "基于分支" : "选择分支"}</span>
						<Select showSearch optionFilterProp="label" placeholder="选择本地分支" value={source} disabled={busy} onChange={value => {setSource(value); setDeleteTarget(undefined);}}
							options={snapshot.branches.map(ref => ({
								value: ref.name, label: ref.name + " · " + ref.hash.slice(0, 10),
								disabled: action === "branches/delete" && ref.name === snapshot.current
							}))}/>
						{needsName && <Input placeholder="新分支名称" value={input} onChange={event => setInput(event.target.value)}/>}
						{action === "branches/create" && <Typography.Text type="secondary">创建后仍停留在当前分支。</Typography.Text>}
						{deleting && <>
							{(deleteTarget || target) && <Checkbox checked={!!deleteTarget} disabled={busy}
								onChange={event => setDeleteTarget(event.target.checked ? target : undefined)}>
								同时删除远程分支 <Typography.Text code>{(deleteTarget ?? target)?.remote}/{(deleteTarget ?? target)?.branch}</Typography.Text>
							</Checkbox>}
							<Alert type="warning" showIcon title={snapshot.branches.length < 2 ? "不能删除最后一个本地分支" :
								"仅删除已合入当前分支的本地分支。"} description={deleteTarget ?
								"先删除本地分支，再删除远程分支。远程删除失败不会恢复本地分支。" : "远程分支会保留。"}/>
						</>}
					</>}
					{action === "stash/push" && <>
						{snapshot.duplicateUnavailable && <Alert type="warning" showIcon title="无法核对重复记录，保存仍会新增一条 Stash。"/>}
						{duplicate && <Alert type="warning" showIcon title={`已有 ${duplicate.count} 条 Stash 与当前修改相同`}
							description={<div style={{overflowWrap: "anywhere"}}>
								<div>{`stash@{${duplicate.index}}`} · {duplicate.subject}</div>
								继续保存会新增一条记录，已有记录会保留。
							</div>}/>}
						<Input placeholder="Stash 说明（可选）" value={input} onChange={event => setInput(event.target.value)}/>
						<span>保存已暂存、未暂存和未跟踪的文件，并将工作区恢复到当前提交。忽略的文件会留在原处。</span>
						{!affected?.length && <Alert type="info" showIcon title="没有可保存的修改"/>}
					</>}
					{action === "cherry-pick" && <span>将提交 <Typography.Text code>{commitHash}</Typography.Text> 应用到当前分支，并生成一条新提交。</span>}
					{action === "cherry-pick/continue" && <span>将所有已暂存的修改提交，完成本次 Cherry-pick（{snapshot.cherryPick?.commit.slice(0, 10)}）。</span>}
					{action === "cherry-pick/abort" && <Alert type="warning" showIcon title={`中止 Cherry-pick（${snapshot.cherryPick?.commit.slice(0, 10)}）将丢弃冲突处理结果和已暂存的修改，恢复到操作前的版本。`}/>}
					{affected && <div>
						<Typography.Text type="secondary">涉及 {affected.length} 个文件</Typography.Text>
						<div style={{maxHeight: 140, overflow: "auto", overflowWrap: "anywhere"}}>
							{affected.map(file => <div key={file.path}>{file.path}</div>)}
						</div>
					</div>}
				</>}
				{error && <Alert type="error" showIcon title={error}/>}
			</Flex>
		</Modal>
	</>;
}
