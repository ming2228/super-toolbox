import {useEffect, useRef, useState, type CSSProperties} from "react";
import {Alert, App, Button, Empty, Flex, Modal, Spin, Tag, Typography, Tooltip, theme} from "antd";
import {BranchesOutlined, DeleteOutlined, ReloadOutlined} from "@ant-design/icons";
import {apiUrl} from "../../http/apiBase.ts";
import http from "../../http/defaultInstance.ts";
import {diffLineKind} from "./gitLogModel.ts";
import "./GitStash.css";

type Props = {
	repoId: string;
	worktree?: string;
	disabled: boolean;
	canApply: boolean;
	revision: number;
	onClose: () => void;
	onRefresh: () => void;
};
type Entry = {hash: string; index: number; subject: string; branch: string; time: number; fileCount: number};
type Snapshot = {current: string | null; head: string | null; restoreBlocked: string; stashes: Entry[]};
type StashFile = {path: string; status: string; kind: "tracked" | "index" | "untracked"};
type Action = "apply" | "pop" | "drop";
const actions = {
	apply: {label: "恢复并保留记录", success: "已恢复修改，原记录已保留"},
	pop: {label: "恢复并移除记录", success: "已恢复修改并删除原记录"},
	drop: {label: "删除记录", success: "已删除记录，工作区未改变"}
};
const versions = {tracked: "工作区", index: "暂存区", untracked: "未跟踪"};
const date = new Intl.DateTimeFormat("zh-CN", {dateStyle: "short", timeStyle: "medium", hour12: false});
const refName = (item: Entry) => `stash@{${item.index}}`;
const {Text} = Typography;

function revealEntry(button: HTMLButtonElement | null) {
	if (button) button.scrollIntoView({block: "nearest"});
}

// Each level is keyed by its parent selection. Discard responses for closed or replaced panels.
function useStashRead<T>(url: string) {
	const [response, setResponse] = useState<AppClient.Result<T>>();
	const [revision, setRevision] = useState(0);
	useEffect(() => {
		const controller = new AbortController();
		void http.get<T>(url, undefined, {signal: controller.signal}).then(result => {
			if (!controller.signal.aborted) setResponse(result);
		});
		return () => controller.abort();
	}, [url, revision]);
	const reload = () => {
		setResponse(undefined);
		setRevision(n => n + 1);
	};
	return {response, reload};
}

function ReadError({text, retry}: {text: string; retry: () => void}) {
	return <Alert type="error" showIcon title={text || "读取失败"} action={<Button size="small" onClick={retry}>重试</Button>}/>;
}

function StashDiff({url}: {url: string}) {
	const {response, reload} = useStashRead<{diff: string}>(url);
	if (!response) return <Spin className="git-stash-center"/>;
	if (!response.success) return <ReadError text={response.message} retry={reload}/>;
	if (!response.result.diff) return <Text type="secondary" className="git-stash-center">没有可显示的差异</Text>;
	return <pre className="git-stash-diff" aria-label="文件差异" tabIndex={0}>
		{response.result.diff.split("\n").map((line, i) =>
			<span key={i} data-kind={diffLineKind(line)}>{line}{"\n"}</span>
		)}
	</pre>;
}

function StashFiles({base, hash, worktree}: {base: string; hash: string; worktree?: string}) {
	const params = worktree ? {worktree, hash} : {hash};
	const {response, reload} = useStashRead<{files: StashFile[]}>(http.formatUri(base + "files", params));
	const [selected, setSelected] = useState(0);
	if (!response) return <Spin className="git-stash-center"/>;
	if (!response.success) return <ReadError text={response.message} retry={reload}/>;
	const files = response.result.files;
	const file = files[selected];
	if (!file) return <Text type="secondary" className="git-stash-center">没有文件变更</Text>;
	const url = http.formatUri(base + "diff", {...params, path: file.path, kind: file.kind});
	return <>
		<div className="git-stash-files" aria-label="变更文件">
			{files.map(({path, status, kind}, index) =>
				<button type="button" key={kind + path} aria-pressed={selected === index}
					onClick={() => setSelected(index)} title={path}>
					<Tag color={status === "A" ? "green" : status === "D" ? "red" : "blue"}>{status}</Tag>
					<span className="git-stash-path">{path}</span>
					<small>{versions[kind]}</small>
				</button>
			)}
		</div>
		<div className="git-stash-caption">
			{file.kind === "untracked" ? "未跟踪文件" : "保存时的基准提交 → " + versions[file.kind]} · {file.path}
		</div>
		<StashDiff key={url} url={url}/>
	</>;
}

export default function GitStash({repoId, worktree, disabled, canApply, revision, onClose, onRefresh}: Props) {
	const {token} = theme.useToken();
	const {message} = App.useApp();
	const base = apiUrl("/git/repos/" + encodeURIComponent(repoId) + "/stash/");
	const endpoint = (action: string) => http.formatUri(base + action, worktree ? {worktree} : undefined);
	const {response, reload} = useStashRead<Snapshot>(endpoint("list"));
	const [selected, setSelected] = useState<Entry>();
	const [confirm, setConfirm] = useState<Action>();
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<{type: "error" | "warning"; text: string}>();
	const data = response?.success ? response.result : undefined;
	const entries = data?.stashes ?? [];
	// Indices can shift on refresh. Never silently switch to another hash at the same index.
	const item = selected ? entries.find(e => e.index === selected.index && e.hash === selected.hash)
		?? entries.find(e => e.hash === selected.hash) : entries[0];
	const blocked = !canApply ? "当前 Git 不支持恢复 Stash，请先在「Git 环境」中切换版本。" : data?.restoreBlocked || (!data?.current || !data.head ? "请先检出有提交的本地分支" : "");
	const locked = busy || disabled;
	const target = data?.current || "分离 HEAD";

	const seen = useRef(revision);
	useEffect(() => {
		if (busy || confirm || seen.current === revision) return;
		seen.current = revision;
		if (item) setSelected(item);
		reload();
	}, [revision, busy, confirm, item, reload]);

	function refreshList() {
		if (item) setSelected(item);
		setNotice(undefined);
		reload();
	}

	async function submit() {
		if (!confirm || !item || !data || locked || (confirm !== "drop" && blocked)) return;
		setSelected(item);
		setBusy(true);
		setNotice(undefined);
		const result = await http.post<{status: "ok" | "kept"; message?: string}>(endpoint(confirm), {
			branch: data.current, head: data.head, hash: item.hash, index: item.index
		});
		setBusy(false);
		setConfirm(undefined);
		if (!result.success) {
			setNotice({type: "error", text: result.message || "操作失败，请检查最新状态"});
		} else if (result.result.status === "kept") {
			setNotice({type: "warning", text: result.result.message || "已恢复修改，但未能删除原记录，请勿重复恢复。"});
		} else {
			message.success(`${refName(item)} · ${actions[confirm].success}`);
			if (confirm !== "apply" && entries.length === 1) {
				if (confirm === "pop") onRefresh();
				onClose();
				return;
			}
			if (confirm !== "apply") setSelected(undefined);
		}
		reload();
		if (confirm !== "drop") onRefresh();
	}

	return <Modal open centered width={1060} footer={null} closable={!busy} keyboard={!confirm}
		onCancel={() => {if (!confirm) onClose();}}
		title={<Flex align="center" gap={10}>
			管理 Stash
			{data && <Text type="secondary">共 {entries.length} 条</Text>}
			<Button size="small" type="text" icon={<ReloadOutlined spin={!response}/>} aria-label="刷新 Stash"
				title="刷新 Stash" disabled={!response || !!confirm} onClick={refreshList}/>
		</Flex>}>
		<div className="git-stash" style={{
			"--stash-line": token.colorBorderSecondary, "--stash-muted": token.colorTextSecondary,
			"--stash-fill": token.colorFillQuaternary, "--stash-hover": token.colorFillTertiary,
			"--stash-selected": token.colorPrimaryBg, "--stash-accent": token.colorPrimary,
			"--stash-add": token.colorSuccessBg, "--stash-del": token.colorErrorBg
		} as CSSProperties}>
			{notice && <Alert type={notice.type} showIcon title={notice.text} closable onClose={() => setNotice(undefined)}/>}
			{!response ? <Spin className="git-stash-center"/> : !response.success ?
				<ReadError text={response.message} retry={reload}/> : !entries.length ?
				<Empty className="git-stash-center" description="暂无 Stash 记录"/> : <>
					<div className="git-stash-grid">
						<div className="git-stash-list" aria-label="Stash 记录">
							{entries.map(entry =>
								<button type="button" key={entry.index} aria-pressed={entry === item} ref={entry === item ? revealEntry : undefined}
									onClick={() => setSelected(entry)}>
									<div><code>{refName(entry)}</code><small>{date.format(entry.time * 1000)}</small></div>
									<strong>{entry.subject || "无说明"}</strong>
									<div><span><BranchesOutlined/> {entry.branch || "来源分支未知"}</span>
										<small>{entry.fileCount} 个文件</small></div>
								</button>
							)}
						</div>
						<div className="git-stash-preview">
							{item ? <StashFiles key={item.hash} base={base} worktree={worktree} hash={item.hash}/>
								: <Text className="git-stash-center" type="secondary">记录已变化，请重新选择</Text>}
						</div>
					</div>
					{blocked && <Alert type="info" showIcon title={blocked}/>}
					<Flex align="center" wrap gap={8}>
						<Text style={{flex: "1 1 180px"}} type="secondary">
							{item && <Text code>{refName(item)}</Text>} 当前分支 <strong>{target}</strong>
						</Text>
						<Tooltip title="git stash drop · 删除这条记录，不修改工作区">
							<Button danger icon={<DeleteOutlined/>} disabled={locked || !item} onClick={() => setConfirm("drop")}>{actions.drop.label}</Button>
						</Tooltip>
						<Tooltip title="git stash pop · 恢复修改和暂存状态，成功后移除记录">
							<Button disabled={locked || !item || !!blocked} onClick={() => setConfirm("pop")}>{actions.pop.label}</Button>
						</Tooltip>
						<Tooltip title="git stash apply · 恢复修改和暂存状态，保留记录供再次使用">
							<Button type="primary" disabled={locked || !item || !!blocked} onClick={() => setConfirm("apply")}>{actions.apply.label}</Button>
						</Tooltip>
					</Flex>
				</>}
		</div>
		{confirm && item && <Modal open centered title={`${actions[confirm].label} · ${refName(item)}？`}
			closable={!busy} confirmLoading={busy} cancelText="取消" okText={actions[confirm].label}
			cancelButtonProps={{disabled: busy}} okButtonProps={{danger: confirm === "drop", disabled: locked || (confirm !== "drop" && !!blocked)}}
			onCancel={() => {if (!busy) setConfirm(undefined);}} onOk={() => void submit()}>
			<Flex vertical gap={12} style={{marginBlock: 16, overflowWrap: "anywhere"}}>
				<Text><Text code>{item.hash.slice(0, 10)}</Text> {item.subject || "无说明"} · {item.fileCount} 个文件</Text>
				<Text type="secondary"><BranchesOutlined/> {item.branch || "来源分支未知"} · {date.format(item.time * 1000)}</Text>
				{confirm === "drop" ?
					<Alert type="warning" showIcon title="删除后无法通过 Stash 恢复这条记录。工作区文件不会改变。"/> :
					<span>将修改和暂存状态恢复到 <strong>{target}</strong> 分支。
						{confirm === "pop" ? "仅在恢复成功后删除原记录。" : "原记录会保留。"}
					</span>}
			</Flex>
		</Modal>}
	</Modal>;
}
