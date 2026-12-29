import {submoduleBlock, type SubmoduleNavigation} from "../../../shared/gitSubmodule.ts";
import {VirtualChanges} from "../components/git/VirtualChanges";
import {pickServerDirectory} from "../utils/serverPathPicker.ts";
import GitEnvironmentManager, {useGitEnvironment} from "../components/git/GitEnvironmentManager";
import {gitCapabilities, unsupportedActions} from "../components/git/gitCapabilities";
import {useGitWatch} from "../components/git/useGitWatch.ts";
import {displayPath, locationIssue, repoLocation} from "../components/git/gitLocation.ts";
import {pendingTarget, retainChecked} from "../components/git/gitRefresh.ts";
import {layoutCommitGraph} from "../../../shared/gitGraph.ts";
import GitScopePicker from "../components/git/GitScopePicker.tsx";
import GitOperations, {type GitAction} from "../components/git/GitOperations.tsx";
import GitStash from "../components/git/GitStash.tsx";
import {trackedLocal, type RemoteBranch} from "../components/git/gitBranchPicker.ts";
import SwitchPrompt from "../components/git/SwitchPrompt.tsx";
import GitRemote, {type GitRemoteHandle, type RemoteSnapshot} from "../components/git/GitRemote.tsx";
import GitCredentialsSettings from "../components/git/GitCredentialsSettings.tsx";
import GitTracking from "../components/git/GitTracking.tsx";
import {saveDownload} from "../utils/saveDownload.ts";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {
	Alert,
	App,
	Button,
	Checkbox,
	Dropdown,
	Empty,
	Flex,
	Input,
	List,
	Modal,
	Popconfirm,
	Radio,
	Select,
	Spin,
	Switch,
	Segmented,
	Tooltip,
	Tag,
	Typography,
	message,
	theme
} from "antd";
import {
	ArrowUpOutlined,
	BranchesOutlined,
	CheckCircleOutlined,
	CloudDownloadOutlined,
	CopyOutlined,
	DeleteOutlined,
	EditOutlined,
	EllipsisOutlined,
	FileTextOutlined,
	FolderOpenOutlined,
	HistoryOutlined,
	MergeOutlined,
	InboxOutlined,
	FolderOutlined,
	PlusOutlined,
	ReloadOutlined,
	SettingOutlined,
	UpOutlined
} from "@ant-design/icons";
import gitApi, {
	type Selection, type SwitchTarget,
	type GitAccess,
	type GitCommit,
	type GitFileChange,
	type WorkspaceFile,
	type GitRepo,
	type RelocationPreview,
	type GitWorktree,
	type GitBranchList,
	type RevertGuard,
	type ResetMode
} from "../http/git.ts";
import {isLocalRunnerService} from "../http/serviceContext.ts";
import localFiles, {type HostFsBrowseResult} from "../http/localFiles.ts";
import {
	branchLabel,
	nextSkip,
	commitLaneLayout,
	parseSideBySideDiff,
	showWorktreeSelect,
	type GitMainTab,
	type SideBySideRow
} from "../components/git/gitLogModel.ts";
import {highlightDiffSides} from "../components/git/diffHighlightLoader.ts";
import {userStorage} from "../utils/userStorage.ts";
import {copyToClipboard} from "../utils/utils.ts";
import GitConflictEditor, {type ConflictDraft} from "../components/git/GitConflictEditor.tsx";
import type {HighlightLine} from "../components/git/diffHighlight.ts";
import "../components/git/diffHighlight.css";
import "../components/git/commitList.css";
import "../components/git/gitWorkspace.css";

const {Text} = Typography;

const graphPreference = "git.showCommitGraph";
const LANE_COLORS = ["#1677ff", "#52c41a", "#fa8c16", "#eb2f96", "#722ed1", "#13c2c2", "#faad14", "#f5222d"];
const DIFF_BEFORE_BG = "rgba(180, 60, 70, 0.22)";
const DIFF_AFTER_BG = "rgba(40, 130, 70, 0.22)";
const DIFF_EMPTY_BG = "rgba(255, 255, 255, 0.04)";
const DIFF_LINE_HEIGHT = 20;
type GitContextMenu = {x: number; y: number; commit: GitCommit};
type CommitActionRequest = {repoId: string; worktree?: string; commit: GitCommit; guard: RevertGuard};

function changeSpan(rows: SideBySideRow[], index: number): number {
	const id = rows[index].changeId;
	if (id == null || (index > 0 && rows[index - 1].changeId === id)) return 0;
	let count = 1;
	while (index + count < rows.length && rows[index + count].changeId === id) count++;
	return count;
}

function renderDiffText(text: string, tokens: HighlightLine | null | undefined) {
	if (!tokens) return text;
	return tokens.map((token, index) =>
		token.className ? (
			<span key={index} className={token.className}>{token.text}</span>
		) : (
			<span key={index}>{token.text}</span>
		)
	);
}

function DiffView({text, loading, added}: {text: string; loading: boolean; added: boolean}) {
	const {token} = theme.useToken();
	const diff = useMemo(() => text.length > 0 ? parseSideBySideDiff(text) : null, [text]);
	const rows = diff?.rows ?? [];
	const showBefore = !added;
	const [sideTokens, setSideTokens] = useState<{
		left: Array<HighlightLine | null> | null;
		right: Array<HighlightLine | null> | null;
	}>({left: null, right: null});
	useEffect(() => {
		let cancelled = false;
		setSideTokens({left: null, right: null});
		if (!diff || diff.rows.length === 0) return;
		void highlightDiffSides(diff.rows, diff.beforePath, diff.afterPath).then((result) => {
			if (!cancelled) setSideTokens(result);
		});
		return () => {
			cancelled = true;
		};
	}, [text]);
	return (
		<div
			style={{
				flex: 1,
				minWidth: 0,
				minHeight: 0,
				margin: 0,
				overflowX: "hidden",
				overflowY: "auto",
				border: `1px solid ${token.colorBorderSecondary}`,
				borderRadius: token.borderRadius,
				fontSize: 12,
				lineHeight: `${DIFF_LINE_HEIGHT}px`,
				background: token.colorFillQuaternary,
				fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
			}}
		>
			{loading ? (
				<div style={{padding: 8}}>加载中…</div>
			) : rows.length === 0 ? (
				<div style={{padding: 8}}>{text.trim() || "没有差异"}</div>
			) : (
				<table style={{width: "100%", tableLayout: "fixed", borderCollapse: "collapse"}}>
					<colgroup>
						{showBefore && (
							<>
								<col style={{width: 52}} />
								<col />
								<col style={{width: 36}} />
							</>
						)}
						<col style={{width: 52}} />
						<col />
					</colgroup>
					<thead>
						<tr>
							{showBefore && (
								<th
									colSpan={2}
									style={{
										position: "sticky",
										top: 0,
										zIndex: 1,
										padding: "4px 8px",
										textAlign: "left",
										fontWeight: 500,
										whiteSpace: "normal",
										overflowWrap: "anywhere",
										background: token.colorBgElevated,
										borderBottom: `1px solid ${token.colorBorderSecondary}`
									}}
								>
									修改前{diff?.beforePath ? `  ${diff.beforePath}` : ""}
								</th>
							)}
							{showBefore && (
								<th style={{position: "sticky", top: 0, zIndex: 1, background: token.colorBgElevated}} />
							)}
							<th
								colSpan={2}
								style={{
									position: "sticky",
									top: 0,
									zIndex: 1,
									padding: "4px 8px",
									textAlign: "left",
									fontWeight: 500,
									whiteSpace: "normal",
									overflowWrap: "anywhere",
									background: token.colorBgElevated,
									borderBottom: `1px solid ${token.colorBorderSecondary}`
								}}
							>
								{added ? (diff?.afterPath ?? "") : `修改后${diff?.afterPath ? `  ${diff.afterPath}` : ""}`}
							</th>
						</tr>
					</thead>
					<tbody>
						{rows.map((row, index) => {
							const span = showBefore ? changeSpan(rows, index) : 0;
							const changed = row.changeId != null;
							const leftBg = changed ? (row.left ? DIFF_BEFORE_BG : DIFF_EMPTY_BG) : undefined;
							const rightBg = changed ? (row.right ? DIFF_AFTER_BG : DIFF_EMPTY_BG) : undefined;
							return (
								<tr key={index}>
									{showBefore && (
										<td
											style={{
												padding: "0 8px",
												textAlign: "right",
												verticalAlign: "top",
												color: token.colorTextSecondary,
												userSelect: "none",
												background: leftBg,
												boxShadow: changed && row.left ? "inset -3px 0 0 rgba(220, 80, 90, 0.9)" : undefined
											}}
										>
											{row.left?.lineNo ?? ""}
										</td>
									)}
									{showBefore && (
										<td
											style={{
												padding: "0 8px",
												whiteSpace: "pre-wrap",
												overflowWrap: "anywhere",
												verticalAlign: "top",
												background: leftBg
											}}
										>
											{renderDiffText(row.left?.text ?? "", sideTokens.left?.[index])}
										</td>
									)}
									{showBefore && span > 0 ? (
										<td rowSpan={span} style={{padding: 0, position: "relative", verticalAlign: "top"}}>
											<div
												title="对应修改"
												style={{
													position: "absolute",
													inset: "1px 4px",
													border: "1px solid rgba(130, 170, 255, 0.55)",
													borderRadius: 4,
													display: "flex",
													alignItems: "center",
													justifyContent: "center",
													color: "#8ab4f8",
													background: "rgba(130, 170, 255, 0.08)"
												}}
											>
												<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
													<path
														d="M3 8h9M8.5 4.5 12.5 8 8.5 11.5"
														stroke="currentColor"
														strokeWidth="1.6"
														strokeLinecap="round"
														strokeLinejoin="round"
													/>
												</svg>
											</div>
										</td>
									) : showBefore && row.changeId == null ? (
										<td />
									) : null}
									<td
										style={{
											padding: "0 8px",
											textAlign: "right",
											verticalAlign: "top",
											color: token.colorTextSecondary,
											userSelect: "none",
											background: rightBg,
											boxShadow: changed && row.right ? "inset 3px 0 0 rgba(60, 170, 90, 0.9)" : undefined
										}}
									>
										{row.right?.lineNo ?? ""}
									</td>
									<td
										style={{
											padding: "0 8px",
											whiteSpace: "pre-wrap",
											overflowWrap: "anywhere",
											verticalAlign: "top",
											background: rightBg
										}}
									>
										{renderDiffText(row.right?.text ?? "", sideTokens.right?.[index])}
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}
		</div>
	);
}

function CommitLane({row, lanes}: {
	row: ReturnType<typeof layoutCommitGraph>[number];
	lanes: ReturnType<typeof commitLaneLayout>;
}) {
	return (
		<span className="git-commit-lane" style={{width: lanes.width}} aria-hidden>
			<svg width={lanes.width} height="100%" fill="none" strokeWidth={lanes.stroke}>
				{row.through.map(lane => <line key={lane} opacity={lanes.throughOpacity} x1={lanes.x(lane)} x2={lanes.x(lane)}
					y1="0" y2="100%" stroke={LANE_COLORS[lane % LANE_COLORS.length]}/>)}
				{row.incoming && <line x1={lanes.x(row.lane)} x2={lanes.x(row.lane)} y1="0" y2={22} stroke={LANE_COLORS[row.lane % LANE_COLORS.length]} />}
				{row.parentLanes.map((lane, index) => <g key={index} stroke={LANE_COLORS[lane % LANE_COLORS.length]}>
					<path d={`M${lanes.x(row.lane)} 22 C${lanes.x(row.lane)} 36 ${lanes.x(lane)} 30 ${lanes.x(lane)} 44`}/>
					<line x1={lanes.x(lane)} x2={lanes.x(lane)} y1={44} y2="100%"/>
				</g>)}
				<circle cx={lanes.x(row.lane)} cy={22} r={lanes.radius} fill={LANE_COLORS[row.lane % LANE_COLORS.length]} />
			</svg>
		</span>
	);
}

function shortHash(hash: string): string {
	return hash.slice(0, 7);
}

function formatDate(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function Unpushed({target, detail = false}: {target?: string; detail?: boolean}) {
	if (!target) return null;
	const label = "尚未推送到 " + target;
	return <Tooltip title={label}>
		<span className="git-unpushed" role="img" aria-label={label} title="">
			<ArrowUpOutlined/>{detail && "未推送"}
		</span>
	</Tooltip>;
}

export default function GitPage() {
	const {token} = theme.useToken();
	const [tab, setTab] = useState<GitMainTab>("changes");

	const [repos, setRepos] = useState<GitRepo[]>([]);
	const [reposLoading, setReposLoading] = useState(false);
	const [repoId, setRepoId] = useState<string | null>(null);

	const [overviewRepoId, setOverviewRepoId] = useState<string | null>(null);
	const [degraded, setDegraded] = useState(false);
	const environment = useGitEnvironment();
	const caps = gitCapabilities(environment.tool);
	const unsupported = unsupportedActions(environment.tool);
	const unavailable = !caps.basic || degraded;
	const manageGit = () => environment.setOpen(true);
	const [worktrees, setWorktrees] = useState<GitWorktree[]>([]);
	const [worktree, setWorktree] = useState<{repoId: string; path: string} | null>(null);
	const repo = repos.find(item => item.id === repoId);
	const worktreePath = worktree && worktree.repoId === repoId ? worktree.path : repo?.path;
	const [reloadTick, setReloadTick] = useState(0);
	// Wait for permissions before mounting GitRemote. Changing its access key mid-menu
	// clears and repopulates remote rows, dismissing a right-click selection.
	const [access, setAccess] = useState<GitAccess>();
	useEffect(() => {
		let active = true;
		void gitApi.access().then(res => {
			if (!active) return;
			const next = res.success ? res.result : undefined;
			setAccess({local: next?.local === true && isLocalRunnerService(),
				credentials: next?.credentials === true, system: next?.system === true});
		});
		return () => {active = false;};
	}, [reloadTick]);

	const [showGraph, setShowGraph] = useState(() => {
		try { return userStorage.getItem(graphPreference) === "true"; }
		catch { return false; }
	});
	const toggleGraph = (enabled: boolean) => {
		setShowGraph(enabled);
		try { userStorage.setItem(graphPreference, String(enabled)); }
		catch { /* Keep the session preference if storage is unavailable. */ }
	};
	const [allBranches, setAllBranches] = useState(false);
	const [commits, setCommits] = useState<GitCommit[]>([]);
	const [skip, setSkip] = useState(0);
	const [hasMore, setHasMore] = useState(false);
	const [legacyPushNotice, setPushNotice] = useState<string>();
	const [logLoading, setLogLoading] = useState(false);

	const [selectedHash, setSelectedHash] = useState<string | null>(null);
	const [files, setFiles] = useState<GitFileChange[]>([]);
	const [filesLoading, setFilesLoading] = useState(false);
	const [selectedFile, setSelectedFile] = useState<string | null>(null);
	const [diff, setDiff] = useState("");
	const [diffLoading, setDiffLoading] = useState(false);

	const [branches, setBranches] = useState<string[]>([]);
	const [currentBranch, setCurrentBranch] = useState<string | null>(null);
	const [currentHead, setCurrentHead] = useState("");
	const [remoteSnapshot, setRemoteSnapshot] = useState<RemoteSnapshot>();
	const [trackRequest, setTrackRequest] = useState<RemoteBranch & {url: string}>();
	const [trackName, setTrackName] = useState("");
	const [switchPrompt, setSwitchPrompt] = useState<{target: SwitchTarget; state: Selection}>();
	const [switching, setSwitching] = useState(false);
	const {modal} = App.useApp();
	const remoteHandle = useRef<GitRemoteHandle>(null);
	const [credentialsOpen, setCredentialsOpen] = useState(false);
	const [credentialRevision, setCredentialRevision] = useState(0);
	const [tracking, setTracking] = useState<string>();
	const [branchPickerOpen, setBranchPickerOpen] = useState(false);
	const [branchSource, setBranchSource] = useState<string>();
	const [action, setAction] = useState<GitAction | "stash/manage">();
	const [cloneRequested, setCloneRequested] = useState(false);
	const [syncing, setSyncing] = useState(false);
	const [listingTooLarge, setListingTooLarge] = useState(false);
	const [workspaceError, setWorkspaceError] = useState("");
	const [pathIssue, setPathIssue] = useState<ReturnType<typeof locationIssue>>();
	const [relocating, setRelocating] = useState<GitRepo>();
	const [preview, setPreview] = useState<RelocationPreview>();
	const [syncName, setSyncName] = useState(false);
	const [latest, setLatest] = useState<GitCommit>();
	const [contextMenu, setContextMenu] = useState<GitContextMenu | null>(null);
	const [mergeState, setMergeState] = useState<{conflicts: string[]} | undefined>();
	const [revertState, setRevertState] = useState<GitBranchList["revert"]>();
	const [revertRequest, setRevertRequest] = useState<CommitActionRequest | null>(null);
	const [resetRequest, setResetRequest] = useState<CommitActionRequest | null>(null);
	const [resetMode, setResetMode] = useState<ResetMode>("mixed");
	const [hardResetConfirmed, setHardResetConfirmed] = useState(false);
	const [mergeRequest, setMergeRequest] = useState<{source: string; target: string; repoId: string; worktree?: string; remoteSource?: RemoteBranch} | null>(null);
	const [merging, setMerging] = useState(false);
	const [resolvingConflict, setResolvingConflict] = useState(false);
	const conflictDrafts = useRef(new Map<string, ConflictDraft>());
	const [changeFiles, setChangeFiles] = useState<WorkspaceFile[]>([]);
	const [snapshot, setSnapshot] = useState<{repoId: string; worktree?: string; version: string; revision?: Selection["revision"]}>();
	const [manualChecks, setChecked] = useState<string[]>([]);
	const [stagedOnly, setStagedOnly] = useState(false);
	const [cherryPickState, setCherryPickState] = useState<GitBranchList["cherryPick"]>();
	const [pickHash, setPickHash] = useState<string>();
	const [search, setSearch] = useState("");
	const [byAuthor, setByAuthor] = useState(false);
	const [baseCommit, setBaseCommit] = useState<GitCommit>();
	const [comparison, setComparison] = useState<GitCommit>();
	const [changesLoading, setChangesLoading] = useState(false);
	const [selectedChangePath, setSelectedChangePath] = useState<string | null>(null);
	const [childRepo, setChildRepo] = useState<{path:string; root:string; version:string}>();
	const [changeDiff, setChangeDiff] = useState("");
	const [changeDiffLoading, setChangeDiffLoading] = useState(false);
	const [commitTitle, setCommitTitle] = useState("");
	const [commitBody, setCommitBody] = useState("");
	const [committing, setCommitting] = useState(false);

	const [pickerOpen, setPickerOpen] = useState(false);
	const [pickerLoading, setPickerLoading] = useState(false);
	const [directory, setDirectory] = useState("");
	const [browse, setBrowse] = useState<HostFsBrowseResult | null>(null);
	const [adding, setAdding] = useState(false);

	// Monotonic tokens: a slower, older response must never overwrite a newer one.
	const overviewSeq = useRef(0);
	const browseSeq = useRef(0);
	const logSeq = useRef(0);
	const filesSeq = useRef(0);
	const diffSeq = useRef(0);
	const workspaceSeq = useRef(0);
	const changeDiffSeq = useRef(0);
	const previews = useRef(new Map<string,string>());

	// Recompute over the loaded pages so edges do not jump at page boundaries.
	const graph = useMemo(() => showGraph && !search ? layoutCommitGraph(commits) : [], [commits, search, showGraph]);
	const lanes = useMemo(() => commitLaneLayout(graph), [graph]);
	const worktreeCount = worktrees.length;
	const activeWorktree = useMemo(
		() => worktrees.find((w) => w.path === worktreePath) ?? worktrees[0] ?? null,
		[worktrees, worktreePath]
	);
	// Only pass ?worktree= when the user can actually pick one.
	const worktreeParam = showWorktreeSelect(worktreeCount) ? (worktreePath ?? undefined) : undefined;
	const [workspaceTick, setWorkspaceTick] = useState(0);
	const [modules, setModules] = useState<SubmoduleNavigation & {repoId:string; worktree?:string}>();
	const navigation = modules && modules.repoId === repoId && modules.worktree === worktreeParam ? modules : undefined;
	const parent = navigation?.parent;
	const pinned = parent?.target;
	const atPinned = !!pinned && !currentBranch && currentHead === pinned;
	useEffect(() => {
		if (!repoId || overviewRepoId !== repoId || degraded) return;
		let active = true;
		void gitApi.submodules(repoId,worktreeParam).then(res => {
			if (!active) return;
			setModules(res.success && res.result ? {...res.result,repoId,worktree:worktreeParam} : undefined);
			if (!res.success) message.warning(res.message || "读取子模块失败");
		});
		return () => {active = false;};
	}, [repoId, overviewRepoId, worktreeParam, degraded, workspaceTick]);
	const version = snapshot && snapshot.repoId === repoId && snapshot.worktree === worktreeParam
		? snapshot.version : "";
	const conflicts = mergeState?.conflicts ?? revertState?.conflicts ?? cherryPickState?.conflicts ?? [];
	const operationActive = Boolean(mergeState || revertState || cherryPickState);
	const busy = committing || merging || switching || resolvingConflict || changesLoading || syncing;
	const large = version.startsWith("list:");
	const stagedFiles = useMemo(() => changeFiles.filter(f => f.staged && !submoduleBlock(f.submodule)).map(f => f.path), [changeFiles]);
	// Merge commits always include the full index, even after refresh or filtering.
	const checked = useMemo(() => mergeState ? changeFiles.filter(file => file.staged).map(file => file.path) : manualChecks,
		[mergeState, changeFiles, manualChecks]);
	const selectedChangeFile = useMemo(() => changeFiles.find(f => f.path === selectedChangePath), [changeFiles, selectedChangePath]);
	const refresh = () => setReloadTick(n => n + 1);
	useEffect(() => {
		setContextMenu(null);
		setTrackRequest(undefined);
		setSwitchPrompt(undefined);
		setSnapshot(undefined);
		setRemoteSnapshot(undefined);
		previews.current.clear();
		setChecked([]);
		setChangeFiles([]);
		setPickHash(undefined);
		setAction(undefined);
		setBranchSource(undefined);
		setSearch("");
		setByAuthor(false);
		setAllBranches(false);
		setLatest(undefined);
		setTab("changes");
		setBaseCommit(undefined);
		setComparison(undefined);
		setCherryPickState(undefined);
		setCommitTitle("");
		setCommitBody("");
		setMergeRequest(null);
		setMergeState(undefined);
		setRevertState(undefined);
		setRevertRequest(null);
		setResetRequest(null);
		setCurrentHead("");
		setCurrentBranch(null);
		setBranches([]);
		setModules(undefined);
	}, [repoId, worktreeParam, repo?.path]);

	const loadRepos = useCallback(async (preferId?: string) => {
		setReposLoading(true);
		try {
			const res = await gitApi.listRepos();
			if (res.code === 200 && res.result) {
				const list = res.result;
				setRepos(list);
				setRepoId((prev) => {
					if (preferId && list.some((r) => r.id === preferId)) return preferId;
					if (prev && list.some((r) => r.id === prev)) return prev;
					return list[0]?.id ?? null;
				});
			} else {
				message.error(res.message || "加载仓库列表失败");
			}
		} finally {
			setReposLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadRepos();
	}, [loadRepos]);

	const resetLog = useCallback(() => {
		logSeq.current++;
		filesSeq.current++;
		diffSeq.current++;
		setCommits([]);
		setPushNotice(undefined);
		setSkip(0);
		setHasMore(false);
		setLogLoading(false);
		setComparison(undefined);
		setSelectedHash(null);
		setFiles([]);
		setSelectedFile(null);
		setDiff("");
	}, []);

	// Overview: worktrees + degraded flag, per repository.
	useEffect(() => {
		const seq = ++overviewSeq.current;
		setPathIssue(undefined);
		setWorkspaceError("");
		setOverviewRepoId(null);
		resetLog();
		if (!repoId || !caps.basic) {
			setWorktrees([]);
			setWorktree(null);
			setDegraded(false);
			return;
		}
		void (async () => {
			const res = await gitApi.getOverview(repoId);
			if (seq !== overviewSeq.current) return;
			if (res.code === 200 && res.result) {
				const data = res.result;
				setDegraded(data.degraded);
				setWorktrees(data.worktrees);
				// Different registered paths can share the same list of linked worktrees.
				setWorktree(prev => prev?.repoId === repoId && data.worktrees.some(w => w.path === prev.path)
					? prev : null);
				setOverviewRepoId(repoId);
			} else {
				setWorktrees([]);
				setWorktree(null);
				setDegraded(false);
				const issue = locationIssue(res.result);
				setPathIssue(issue);
				if (issue) {
					setModules(undefined);
					setSnapshot(undefined);
					setRemoteSnapshot(undefined);
					setMergeState(undefined);
					setRevertState(undefined);
					setCherryPickState(undefined);
					setAction(undefined);
				}
				setWorkspaceError(res.message || "读取仓库信息失败");
			}
		})();
	}, [repoId, repo?.path, reloadTick, resetLog, caps.basic, environment.tool?.id]);

	const fetchLog = useCallback(
		async (fromSkip: number, through = fromSkip) => {
			if (!repoId) return;
			const seq = ++logSeq.current;
			setLogLoading(true);
			try {
				// Replace loaded pages atomically so insertions at HEAD cannot shift later pages.
				const rows = new Map<string, GitCommit>();
				let notice: string | undefined;
				for (let offset = fromSkip; ; ) {
					const res = await gitApi.getLog(repoId, {
						worktree: worktreeParam, search, author: byAuthor, all: allBranches, skip: offset
					});
					if (seq !== logSeq.current) return;
					if (res.code !== 200 || !res.result) {
						message.error(res.message || "读取提交记录失败");
						return;
					}
					const page = res.result;
					if (!offset) notice = page.pushNotice;
					for (const commit of page.commits) rows.set(commit.hash, commit);
					const next = nextSkip(offset, page.hasMore);
					if (next !== null && next <= through) {
						offset = next;
						continue;
					}
					const loaded = Array.from(rows.values());
					if (!fromSkip && !allBranches && !search) setLatest(loaded[0]);
					setCommits(prev => fromSkip ? [...prev, ...loaded] : loaded);
					setSkip(offset);
					setHasMore(page.hasMore);
					if (!fromSkip) {
						setPushNotice(notice);
						setSelectedHash(hash => hash && rows.has(hash) ? hash : null);
					}
					break;
				}
			} finally {
				if (seq === logSeq.current) setLogLoading(false);
			}
		},
		[repoId, worktreeParam, allBranches, search, byAuthor]
	);

	// (Re)load from the first page whenever repo / worktree / all-branches changes.
	useEffect(() => {
		if (unavailable || !repoId || overviewRepoId !== repoId) return;
		resetLog();
		void fetchLog(0);
	}, [repoId, overviewRepoId, worktreeParam, allBranches, fetchLog, resetLog, unavailable]);

	const [refsTick, setRefsTick] = useState(0);
	const [stashTick, setStashTick] = useState(0);
	// Stop outstanding polls while a context menu is open so a late refresh cannot dismiss it.
	useGitWatch(unavailable || branchPickerOpen || environment.open || workspaceError || !version ? null : repoId, worktreeParam, busy || logLoading || overviewRepoId !== repoId, changes => {
		if (changes.workspace) setWorkspaceTick(n => n + 1);
		if (changes.refs) setRefsTick(n => n + 1);
		if (changes.refs || (changes.stash && allBranches)) void fetchLog(0, skip);
		setStashTick(n => n + 1);
	}, refresh, large ? snapshot?.revision : undefined);

	useEffect(() => {
		const seq = ++workspaceSeq.current;
		setListingTooLarge(false);
		const preserve = Boolean(version);
		if (!preserve) setSnapshot(undefined);
		if (!repoId || overviewRepoId !== repoId) {setChangesLoading(false); return;}
		if (degraded) {
			setChangesLoading(false);
			setBranches([]);
			setCurrentBranch(null);
			setMergeState(undefined);
			setRevertState(undefined);
			setChangeFiles([]);
			setSelectedChangePath(null);
			setChangeDiff("");
			return;
		}
		setChangesLoading(true);
		void (async () => {
			try {
				const [branchRes, changeRes] = await Promise.all([
					gitApi.listBranches(repoId, worktreeParam),
					gitApi.browse(repoId, worktreeParam)
				]);
				if (seq !== workspaceSeq.current) return;
				if (branchRes.code === 200 && branchRes.result && Array.isArray(branchRes.result.branches)) {
					setBranches(branchRes.result.branches);
					setCurrentBranch(branchRes.result.current);
					setCurrentHead(branchRes.result.head ?? "");
					setMergeState(branchRes.result.merge);
					setRevertState(branchRes.result.revert);
					setCherryPickState(branchRes.result.cherryPick);
					if (branchRes.result.cherryPick?.conflicts.length) setTab("changes");
				} else {
					message.error(branchRes.message || "读取分支失败");
				}
				if (changeRes.code === 200 && changeRes.result && branchRes.code === 200 && branchRes.result) {
					const {files, version, branch, head} = changeRes.result;
					if (branch !== branchRes.result.current || head !== (branchRes.result.head ?? "")) {
						setWorkspaceError("分支已变化，请刷新后重新选择文件");
						return;
					}
					setWorkspaceError("");
					setSnapshot({repoId, worktree: worktreeParam, version, revision:changeRes.result.revision});
					const light = version.startsWith("list:");
					const eligible = files.filter(file => !submoduleBlock(file.submodule));
					const staged = eligible.filter(file => file.staged);
					const onlyIndex = Boolean(branchRes.result.merge) || (staged.length > 0 && !branchRes.result.revert &&
						!branchRes.result.cherryPick && (preserve ? stagedOnly : true));
					setStagedOnly(onlyIndex);
					setChecked(previous => preserve
						? retainChecked(eligible, onlyIndex, previous)
						: staged.map(file => file.path));
					setChangeFiles(files);
					setSelectedChangePath((prev) =>
						branchRes.result?.merge?.conflicts[0] ?? branchRes.result?.revert?.conflicts[0] ?? branchRes.result?.cherryPick?.conflicts[0] ??
						(prev && files.some((file) => file.path === prev && (!onlyIndex || file.staged)) ? prev : light ? null : staged[0]?.path ?? files[0]?.path ?? null)
					);
				} else {
					setChangeFiles([]);
					setSelectedChangePath(null);
					setSnapshot(undefined);
					setListingTooLarge(changeRes.code === 413 && branchRes.success && !!branchRes.result?.head);
					setWorkspaceError((!branchRes.success ? branchRes.message : changeRes.message) || "读取未提交修改失败");
				}
			} finally {
				if (seq === workspaceSeq.current) setChangesLoading(false);
			}
		})();
	}, [repoId, overviewRepoId, worktreeParam, degraded, workspaceTick]);

	const previousDiff = useRef("");
	useEffect(() => {
		const seq = ++changeDiffSeq.current;
		setChildRepo(undefined);
		const key = JSON.stringify([repoId, worktreeParam, selectedChangePath, stagedOnly]);
		if (!repoId || !selectedChangePath || degraded || !version || conflicts.includes(selectedChangePath)) {
			previousDiff.current = "";
			setChangeDiff("");
			setChangeDiffLoading(false);
			return;
		}
		const path = selectedChangePath;
		if (previousDiff.current !== key) {
			setChangeDiff("");
			setChangeDiffLoading(true);
		}
		previousDiff.current = key;
		const controller = new AbortController();
		const timer = window.setTimeout(async () => {
			try {
				const res = await gitApi.selectionDiff(repoId, path, stagedOnly, worktreeParam, selectedChangeFile?.oldPath, large || !!selectedChangeFile?.submodule, controller.signal);
				if (seq !== changeDiffSeq.current || controller.signal.aborted) return;
				if (res.code === 200) {
					if (res.result && typeof res.result !== "string") {
						if (res.result.submodulePath) setChildRepo({path, root:res.result.submodulePath, version});
						if (large) previews.current.set(path, res.result.fingerprint);
						setChangeDiff(res.result.text);
					} else setChangeDiff(res.result || "");
				} else { setChangeDiff(""); message.error(res.message || "读取未提交差异失败"); }
			} finally {
				if (seq === changeDiffSeq.current && !controller.signal.aborted) setChangeDiffLoading(false);
			}
		}, large ? 100 : 0);
		return () => {window.clearTimeout(timer); controller.abort();};
	}, [repoId, selectedChangePath, worktreeParam, degraded, stagedOnly, snapshot, version, mergeState, cherryPickState, revertState]);

	const openContextMenu = (event: React.MouseEvent, commit: GitCommit) => {
		event.preventDefault();
		event.stopPropagation();
		setContextMenu({commit, x: event.clientX, y: event.clientY});
	};

	const mergeSelectedBranch = async () => {
		if (!caps.merge || !mergeRequest?.source || merging) return;
		setMerging(true);
		try {
			const {repoId, source, target, worktree, remoteSource} = mergeRequest;
			const label = remoteSource ? remoteSource.remote + "/" + source : source;
			const merge = (confirmation?: string) => gitApi.mergeBranch(repoId, source, target, worktree, confirmation, remoteSource);
			let res = await merge();
			if (res.code === 200 && res.result?.status === "unrelated") {
				const proceed = await modal.confirm({
					title: "两个分支没有共同的提交历史",
					content: <>是否将 <Text code>{label}</Text> 合并到 <Text code>{target}</Text>？合并后将保留双方的提交记录。出现冲突时可以处理冲突或中止合并。</>,
					okText: "允许合并", cancelText: "取消", autoFocusButton: "cancel"
				});
				if (!proceed) return;
				res = await merge(res.result.confirmation);
				if (res.result?.status === "unrelated") {
					message.warning("请刷新后重新确认合并");
					return;
				}
			}
			if (res.code === 200 && res.result) {
				setMergeState(res.result.merge);
				if (res.result.status === "conflicts") {
					setTab("changes");
					setSelectedChangePath(res.result.merge?.conflicts[0] ?? null);
					message.warning("合并存在冲突，请先处理冲突或中止合并");
				} else {
					message.success(`已将 ${label} 合并到 ${target}`);
				}
			} else {
				message.error(res.message || "合并失败");
			}
		} finally {
			setMergeRequest(null);
			setMerging(false);
			setReloadTick((n) => n + 1);
		}
	};

	const abortCurrentMerge = async () => {
		if (!repoId || !currentBranch || merging) return;
		setMerging(true);
		try {
			const res = await gitApi.abortMerge(repoId, currentBranch, worktreeParam);
			if (res.code === 200 && res.result) {
				setMergeState(res.result.merge);
				message.success("已中止合并");
			} else {
				message.error(res.message || "中止合并失败");
			}
		} finally {
			setMerging(false);
			setReloadTick((n) => n + 1);
		}
	};

	const contextMenuItems = contextMenu ? [
		{key: "commit", label: shortHash(contextMenu.commit.hash), disabled: true},
		{key: "hash", label: "复制完整哈希"},
		{key: "short-hash", label: "复制短哈希"},
		{key: "author", label: "复制作者"},
		{key: "patch", label: "复制补丁", disabled: degraded},
		{key: "export-patch", label: "导出补丁 (.patch)", disabled: degraded},
		{type: "divider" as const},
		{key: "cherry", label: "Cherry-pick 到当前分支…", disabled: !caps.cherryPick || busy || operationActive || !currentBranch || contextMenu.commit.parents.length > 1},
		{key: "base", label: "设为比较起点"},
		{key: "compare", label: baseCommit ? `比较 ${shortHash(baseCommit.hash)} → 此提交` : "与起点比较", disabled: !baseCommit || contextMenu.commit.hash === baseCommit.hash},
		{key: "reset", label: "将当前分支重置到此提交…", disabled: !repoId || !currentBranch || !currentHead || changesLoading || degraded || merging || committing || switching || resolvingConflict || operationActive},
		{key: "revert", label: "撤销此提交…", danger: true, disabled: !repoId || !currentBranch || !currentHead || changesLoading || degraded || merging || committing || switching || resolvingConflict || operationActive}
	] : [];

	const selectFile = useCallback(
		async (hash: string, path: string, from?: GitCommit) => {
			if (!repoId) return;
			setSelectedFile(path);
			setDiff("");
			const seq = ++diffSeq.current;
			setDiffLoading(true);
			try {
				const res = from ? await gitApi.compare(repoId, from.hash, hash, worktreeParam, path) : await gitApi.getFileDiff(repoId, hash, path, worktreeParam);
				if (seq !== diffSeq.current) return;
				if (res.code === 200 && typeof res.result === "string") {
					setDiff(res.result);
				} else {
					message.error(res.message || "读取差异失败");
				}
			} finally {
				if (seq === diffSeq.current) setDiffLoading(false);
			}
		},
		[repoId, worktreeParam]
	);

	const selectCommit = useCallback(
		async (hash: string, from?: GitCommit) => {
			if (!repoId) return;
			setComparison(from);
			setSelectedHash(hash);
			setSelectedFile(null);
			setDiff("");
			setFiles([]);
			diffSeq.current++;
			setDiffLoading(false);
			const seq = ++filesSeq.current;
			setFilesLoading(true);
			try {
				const res = from ? await gitApi.compare(repoId, from.hash, hash, worktreeParam) : await gitApi.getCommitFiles(repoId, hash, worktreeParam);
				if (seq !== filesSeq.current) return;
				if (res.code === 200 && Array.isArray(res.result)) {
					setFiles(res.result);
					if (res.result[0]) void selectFile(hash, res.result[0].path, from);
				} else {
					message.error(res.message || "读取文件列表失败");
				}
			} finally {
				if (seq === filesSeq.current) setFilesLoading(false);
			}
		},
		[repoId, worktreeParam, selectFile]
	);

	useEffect(() => {
		if (tab === "log" && !selectedHash && commits[0] && overviewRepoId === repoId) void selectCommit(commits[0].hash);
	}, [tab, selectedHash, commits, overviewRepoId, repoId, selectCommit]);

	const loadEarlier = () => {
		const next = nextSkip(skip, hasMore);
		if (next === null) return;
		void fetchLog(next);
	};

	const applyOperationState = (state: GitBranchList) => {
		conflictDrafts.current.clear();
		setCurrentBranch(state.current);
		setCurrentHead(state.head ?? "");
		setBranches(state.branches);
		setMergeState(state.merge);
		setRevertState(state.revert);
		const firstConflict = state.merge?.conflicts[0] ?? state.revert?.conflicts[0];
		if (firstConflict) setSelectedChangePath(firstConflict);
		setReloadTick((n) => n + 1);
	};

	const copyMenuText = async (text: string) => {
		try {await copyToClipboard(text); message.success("已复制");}
		catch {message.error("复制失败");}
	};

	const handleContextAction = async (key: string) => {
		const menu = contextMenu;
		setContextMenu(null);
		if (!menu) return;
		const commit = menu.commit;
		if (key === "cherry") {setPickHash(commit.hash); return;}
		if (key === "base") {setBaseCommit(commit); return;}
		if (key === "compare" && baseCommit) {void selectCommit(commit.hash, baseCommit); return;}
		if (key === "reset" && repoId && currentBranch && currentHead) {
			setResetMode("mixed");
			setHardResetConfirmed(false);
			setResetRequest({repoId, worktree: worktreeParam, commit, guard: {branch: currentBranch, head: currentHead}});
		} else if (key === "revert" && repoId && currentBranch && currentHead) {
			setRevertRequest({repoId, worktree: worktreeParam, commit, guard: {branch: currentBranch, head: currentHead}});
		} else if ((key === "patch" || key === "export-patch") && repoId) {
			const res = await gitApi.getCommitPatch(repoId, commit.hash, worktreeParam);
			if (res.code !== 200 || !res.result) {message.error(res.message || "读取补丁失败"); return;}
			if (key === "patch") {
				if (res.result.text === null) {message.warning("补丁包含非 UTF-8 内容，请使用导出补丁保留原始编码"); return;}
				await copyMenuText(res.result.text);
			}
			else {
				const bytes = Uint8Array.from(atob(res.result.base64), (char) => char.charCodeAt(0));
				const blob = new Blob([bytes], {type: "application/octet-stream"});
				await saveDownload(blob, `${shortHash(commit.hash)}.patch`);
			}
		} else {
			const values: Record<string, string> = {
				hash: commit.hash, "short-hash": shortHash(commit.hash),
				author: commit.author
			};
			if (key in values) await copyMenuText(values[key]);
		}
	};

	const confirmRevert = async () => {
		if (!revertRequest || merging) return;
		setMerging(true);
		try {
			const res = await gitApi.revertCommit(revertRequest.repoId, revertRequest.commit.hash, revertRequest.guard, revertRequest.worktree);
			if (res.code === 200 && res.result) {
				applyOperationState(res.result);
				setRevertRequest(null);
				setTab("changes");
				if (res.result.revert) message.warning("撤销尚未完成，请处理冲突后继续，或中止撤销");
				else message.success("已生成撤销提交");
			} else message.error(res.message || "撤销失败");
		} finally {setMerging(false);}
	};

	const finishRevert = async (action: "continue" | "abort") => {
		if (!repoId || !revertState || !currentBranch || !currentHead || merging || resolvingConflict) return;
		setMerging(true);
		try {
			const run = action === "continue" ? gitApi.continueRevert : gitApi.abortRevert;
			const res = await run(repoId, {branch: currentBranch, head: currentHead, commit: revertState.commit}, worktreeParam);
			if (res.code === 200 && res.result) {
				applyOperationState(res.result);
				message.success(action === "continue" ? "已完成撤销提交" : "已中止撤销");
			} else message.error(res.message || "操作失败");
		} finally {setMerging(false);}
	};

	const confirmReset = async () => {
		if (!resetRequest || merging || (resetMode === "hard" && !hardResetConfirmed)) return;
		setMerging(true);
		try {
			const res = await gitApi.resetBranch(resetRequest.repoId, resetRequest.commit.hash, resetMode, resetRequest.guard, hardResetConfirmed, resetRequest.worktree);
			if (res.code === 200 && res.result) {
				applyOperationState(res.result);
				setResetRequest(null);
				setTab(resetMode === "hard" ? "log" : "changes");
				if (resetMode === "hard") {setCommitTitle(""); setCommitBody("");}
				message.success(`已将 ${resetRequest.guard.branch} 重置到 ${shortHash(resetRequest.commit.hash)}`);
			} else message.error(res.message || "重置失败");
		} finally {setMerging(false);}
	};

	const loadBrowse = useCallback(async (dirPath?: string, fallback = false) => {
		const seq = ++browseSeq.current;
		setPickerLoading(true);
		try {
			let res = await localFiles.browseHostFs(dirPath);
			if (fallback && !res.success) res = await localFiles.browseHostFs();
			if (seq !== browseSeq.current) return;
			if (res.code === 200 && res.result) {
				setBrowse(res.result);
				setDirectory(res.result.path);
			} else {
				message.error(res.message || "无法浏览目录");
			}
		} finally {
			if (seq === browseSeq.current) setPickerLoading(false);
		}
	}, []);

	const openPicker = () => pickServerDirectory(confirmDirectory, () => {
		setRelocating(undefined);
		setBrowse(null);
		setDirectory("");
		setPickerOpen(true);
		void loadBrowse();
	});

	const openRelocation = () => {
		if (!repo) return;
		setRelocating(repo);
		setBrowse(null);
		setDirectory("");
		setPickerOpen(true);
		void loadBrowse(repoLocation(repo.path).parent, true);
	};

	const confirmRelocation = async () => {
		if (!relocating || !preview || adding) return;
		setAdding(true);
		try {
			if (preview.existingId) {
				await loadRepos(preview.existingId);
			} else {
				const res = await gitApi.relocateRepo(relocating, preview.path, syncName);
				if (!res.success || !res.result) {
					message.error(res.message || "更新仓库目录失败");
					setPreview(undefined);
					setPickerOpen(true);
					return;
				}
				const updated = res.result;
				setWorktree(null);
				setOverviewRepoId(null);
				setRepos(list => list.map(item => item.id === updated.id ? updated : item));
				refresh();
				message.success("仓库目录已更新");
			}
			setPreview(undefined);
			setRelocating(undefined);
		} finally {
			setAdding(false);
		}
	};

	const confirmDirectory = async (path?: string) => {
		if (!path) {
			message.warning("请进入具体目录后再选择（不能选盘符根列表）");
			return;
		}
		setAdding(true);
		try {
			if (relocating) {
				const res = await gitApi.previewRelocation(relocating, path);
				if (!res.success || !res.result) {
					message.error(res.message || "无法验证仓库目录");
					return;
				}
				setSyncName(relocating.name === repoLocation(relocating.path).name);
				setPreview(res.result);
				setPickerOpen(false);
				return;
			}
			const res = await gitApi.addRepo({path});
			if (res.code === 200 && res.result) {
				setPickerOpen(false);
				await loadRepos(res.result.id);
			} else {
				// Keep the current selection and the dialog open.
				message.error(res.message || "添加仓库失败");
			}
		} finally {
			setAdding(false);
		}
	};

	const discard = async (files: WorkspaceFile[]) => {
		if (!caps.restore || !repoId || !version || operationActive || busy || !files.length) return;
		if (files.length > 2000) { message.warning("单次最多放弃 2000 项修改，请分批勾选"); return; }
		const paths = files.map(file => file.path);
		const modules = files.filter(file => file.submodule);
		const single = files.length === 1 ? files[0] : undefined;
		const added = files.filter(file => !file.submodule && file.status === "A").length;
		setCommitting(true);
		try {
			let guard = version;
			if (large) {
				const prepared = await gitApi.prepareSelection(repoId, paths, version, worktreeParam, previews.current);
				if (!prepared.success || !prepared.result) {message.error(prepared.message); return;}
				guard = prepared.result.version;
			}
			const confirmed = await modal.confirm({
				title:single ? single.submodule ? "放弃子模块的版本变更？" : "放弃此项修改？" : `放弃选中的 ${files.length} 项修改？`,
				content:<Flex vertical gap={8}>
					<div style={{maxHeight:180, overflow:"auto", overflowWrap:"anywhere"}}>
						{files.map(file => <div key={file.path}>{file.oldPath && file.oldPath+" → "}{file.path}</div>)}
					</div>
					{added > 0 && <Text type="danger">{added} 个新增文件将从磁盘删除，无法撤销。</Text>}
					{files.length > modules.length + added && <Text>所列文件的暂存和工作区修改都会丢失，无法撤销。</Text>}
					{modules.length > 0 && <>
						<Text>子模块将使用父仓库指定的版本{single?.submodule && <Text code>{single.submodule.head.slice(0,12)}</Text>}。</Text>
						{modules.some(file => file.staged) && <Text>已暂存的子模块版本变更也会一并取消。</Text>}
						<Text strong>不会删除任何提交，也不会改动已有分支。</Text>
					</>}
				</Flex>,
				okText:"确认放弃", okButtonProps:{danger:true}, cancelText:"取消", autoFocusButton:"cancel"
			});
			if (!confirmed) return;
			const result = await gitApi.discard(repoId, paths, guard, worktreeParam);
			if (result.code === 200) message.success(single?.submodule ? "已放弃子模块的版本变更" : `已放弃 ${files.length} 项修改`);
			else message.error(result.message || "放弃修改失败");
			refresh();
		} finally {
			setCommitting(false);
		}
	};

	const submitCommit = async () => {
		if (!caps.commit || !repoId || !version || busy || revertState || cherryPickState || mergeState?.conflicts.length) return;
		const title = commitTitle.trim();
		if (!title) {
			message.warning("请填写标题");
			return;
		}
		if (checked.length === 0 && !mergeState) {
			message.warning("没有可提交的修改");
			return;
		}
		setCommitting(true);
		try {
			if (checked.length > 2000) {message.warning(mergeState ? "合并涉及超过 2000 个暂存文件，请在终端完成合并" : "单次最多提交 2000 个文件，请搜索并分批勾选"); return;}
			let guard = version;
			if (large) {
				const prepared = await gitApi.prepareSelection(repoId, checked, version, worktreeParam, previews.current);
				if (!prepared.success || !prepared.result) {message.error(prepared.message); if (prepared.code === 409) refresh(); return;}
				guard = prepared.result.version;
			}
			if ((large || checked.length >= 100) && !await modal.confirm({
				title:"确认提交到 " + branch + "？", okText:"确认提交", cancelText:"取消", autoFocusButton:"cancel",
				content:mergeState ? `将提交全部 ${checked.length} 个已暂存文件，未暂存的修改会保留在工作区。` : "将提交 " + checked.length + " 个文件的" + (stagedOnly ? "暂存版本" : "最新工作区版本") + "，包括筛选范围外已勾选的文件。请确认没有误选依赖、构建产物或敏感文件。"
			})) return;
			const res = await gitApi.commitChanges(repoId, {title, description: commitBody, version:guard, paths: checked, stagedOnly: Boolean(mergeState) || stagedOnly}, worktreeParam);
			if (res.code === 200) {
				setCommitTitle("");
				setCommitBody("");
				setReloadTick((n) => n + 1);
				message.success("已提交");
			} else {
				message.error(res.message || "提交失败");
				if (res.code === 409) refresh();
			}
		} finally {
			setCommitting(false);
		}
	};

	const removeRepo = async () => {
		if (!repoId) return;
		const res = await gitApi.deleteRepo(repoId);
		if (res.code === 200) {
			setRepoId(null);
			await loadRepos();
		} else {
			message.error(res.message || "移除失败");
		}
	};

	const confirmRemoval = () => modal.confirm({
		title:`从列表移除 ${repo?.name}？`, content:"磁盘上的仓库及文件会保留。", okText:"移除",
		okButtonProps:{danger:true}, cancelText:"取消", onOk:removeRepo
	});
	const selectedCommit = commits.find((c) => c.hash === selectedHash) ?? null;
	const branch = currentBranch || (currentHead
		? (atPinned ? "父仓库指定版本 · " : "分离 HEAD · ") + currentHead.slice(0,7)
		: (activeWorktree ? branchLabel(activeWorktree) : "") || "未选择分支");
	const openRepository = (root: string) => {
		const existing = repos.find(item => item.path === root);
		if (existing) setRepoId(existing.id);
		else void confirmDirectory(root);
	};
	const returnToVersion = async () => {
		if (!repoId || !pinned || !currentHead || atPinned || branchDisabled || !caps.switch) return;
		setSwitching(true);
		try {
			const confirmed = await modal.confirm({
				title:"返回父仓库指定版本？",
				content:<Flex vertical gap={8}>
					<Text>将 {repo?.name} 从 {branch} 切换到 <Text code>{pinned.slice(0,12)}</Text>，退出当前分支，进入分离 HEAD 状态。</Text>
					<Text>分支指向和父仓库暂存区保持不变。有未提交的修改时会停止切换。</Text>
					{!currentBranch && <Text type="warning">如果当前提交尚未保存在分支上，建议先创建分支，方便日后找回。</Text>}
				</Flex>, okText:"返回指定版本", cancelText:"取消"
			});
			if (!confirmed) return;
			const res = await gitApi.checkoutParentVersion(repoId,{head:currentHead,branch:currentBranch,target:pinned},worktreeParam);
			if (res.success) message.success("已返回父仓库指定版本");
			else message.error(res.message || "切换失败");
			refresh();
		} finally {setSwitching(false);}
	};
	const reveal = async () => {
		if (!access?.local || !repoId) return;
		const res = await gitApi.reveal(repoId, worktreeParam);
		if (!res.success) message.error(res.message || "无法打开仓库目录");
	};
	const noChanges = !changeFiles.length && !operationActive;
	const scopeBusy = busy || reposLoading || adding;
	const workspaceReady = Boolean(repoId && overviewRepoId === repoId && version && !workspaceError);
	const oversized = large || listingTooLarge;
	const branchDisabled = (!workspaceReady && !listingTooLarge) || scopeBusy || unavailable || operationActive;
	const remoteData = remoteSnapshot && remoteSnapshot.repoId === repoId && remoteSnapshot.worktree === worktreeParam
		? remoteSnapshot : undefined;
	const pushNotice = remoteData?.pending ? remoteData.pushNotice : legacyPushNotice;
	// A commit can land between the initial log and remote reads, before polling
	// has a baseline. Reconcile once if the two reads still disagree after settling.
	const reconciled = useRef<string | undefined>(undefined);
	const historyHead = commits[0]?.hash;
	const remoteHead = remoteData?.head;
	useEffect(() => {
		if (unavailable || !repoId || overviewRepoId !== repoId || search || allBranches || busy || logLoading || !remoteHead) return;
		if (remoteHead === historyHead) {reconciled.current = undefined; return;}
		const key = JSON.stringify([repoId, worktreeParam, remoteHead, historyHead]);
		if (key === reconciled.current) return;
		const timer = window.setTimeout(() => {
			reconciled.current = key;
			setRefsTick(n => n + 1);
			void fetchLog(0, skip);
		}, 500);
		return () => window.clearTimeout(timer);
	}, [unavailable, repoId, overviewRepoId, worktreeParam, search, allBranches, busy, logLoading,
		remoteHead, historyHead, fetchLog, skip]);
	const upstreams = useMemo(() => new Map(remoteData?.tracking?.map(item => [item.local, item.upstream])), [remoteData]);
	const duplicateName = !!trackRequest && (branches.includes(trackName.trim()) || trackName.trim() === currentBranch);
	const switchTo = async (target: SwitchTarget, confirmed?: {state: Selection; save: "stash" | "temp"}) => {
		if (branchDisabled || !caps.switch || !repoId || (!confirmed && target.branch === currentBranch)) return;
		setSwitching(true);
		try {
			// A large listing is not a full content snapshot. The server must
			// recheck its size, tracked changes and target paths before switching.
			let state: Pick<Selection, "branch" | "head" | "version"> | undefined = oversized
				? {branch: currentBranch, head: currentHead, version} : confirmed?.state;
			if (!state) {
				const latest = await gitApi.selection(repoId, worktreeParam);
				if (!latest.success || !latest.result) {
					message.error(latest.message || "无法检查工作区");
					return;
				}
				const selection = latest.result;
				state = selection;
				if (state.branch !== currentBranch || state.head !== currentHead || selection.conflicts) {
					message.error(selection.conflicts ? "请先处理未解决的冲突" : "当前分支或提交已变化，请重新选择");
					refresh();
					return;
				}
				if (selection.files.length) {
					setTrackRequest(undefined);
					setSwitchPrompt({target, state:selection});
					return;
				}
			}
			const attempt = (ignoreConfirmed = false) => gitApi.switchBranch(repoId, target, state, worktreeParam,
				confirmed?.save, {ignoreConfirmed, untrackedOnly: oversized});
			let res = await attempt();
			if (res.code === 409 && res.message.startsWith("忽略规则将变化")) {
				const proceed = await modal.confirm({
					title:"切换到 " + target.branch + " 前请确认",
					content:res.message, okText:"继续切换", cancelText:"不切换", autoFocusButton:"cancel"
				});
				if (!proceed) {
					setSwitchPrompt(undefined);
					setTrackRequest(undefined);
					return;
				}
				res = await attempt(true);
			}
			setSwitchPrompt(undefined);
			setTrackRequest(undefined);
			if (res.success && res.result) {
				applyOperationState(res.result);
				if (confirmed) message.success((confirmed.save === "stash" ? "已保存到 Stash" : "已创建 temp 提交") + "，已切换到 " + target.branch);
			} else {
				refresh();
				modal.error({title:"分支切换未完成", content:res.message || "请检查工作区状态后重试"});
			}
		} finally {
			setSwitching(false);
		}
	};
	const selectRemote = (target: RemoteBranch) => {
		if (!remoteData || branchDisabled || !caps.switch) return;
		const local = trackedLocal(target, remoteData.tracking ?? [], currentBranch);
		if (local) {
			void switchTo({branch:local});
			return;
		}
		const url = remoteData.remotes.find(item => item.name === target.remote)?.url;
		if (!url) {
			message.error("请检查远端地址");
			return;
		}
		setTrackRequest({remote: target.remote, branch: target.branch, hash: target.hash, url});
		setTrackName(target.branch);
	};
	const submitRemote: GitRemoteHandle["submit"] = (action, body, success) =>
		remoteHandle.current?.submit(action, body, success) ?? Promise.resolve(false);
	const removeRemoteBranch = (target: RemoteBranch & {url: string}) => {
		const ref = target.remote + "/" + target.branch;
		return submitRemote("delete", {...target, confirm: ref}, "已删除远程分支 " + ref);
	};
	const deleteRemote = async (item: RemoteBranch, url: string) => {
		if (!repoId || branchDisabled) return;
		const ref = item.remote + "/" + item.branch;
		if (!await modal.confirm({
			title: "删除远程分支 " + ref + "？",
			content: <>将从 <Text code>{url}</Text> 删除此分支。本地分支会保留。</>,
			okText: "删除远程分支", cancelText: "取消", okButtonProps: {danger:true}, autoFocusButton: "cancel"
		})) return;
		await removeRemoteBranch({...item, url});
	};
	const latestCommit = latest?.hash === currentHead ? latest : commits.find(item => item.hash === currentHead);
	const chooseTab = (value: GitMainTab) => {
		setTab(value);
		if (value === "changes") {
			setSearch("");
			setAllBranches(false);
			setBaseCommit(undefined);
		}
	};
	const showCommitMenu = (event: React.MouseEvent, commit: GitCommit) => {
		const box = event.currentTarget.getBoundingClientRect();
		setContextMenu({commit, x: box.left, y: box.bottom + 4});
	};
	const paneTabs = <div className="git-pane-tabs">
		<div role="tablist" aria-label="仓库视图">
			<button type="button" role="tab" aria-selected={tab === "changes"} disabled={resolvingConflict}
				onClick={() => chooseTab("changes")}><FileTextOutlined/>当前修改
				{!!changeFiles.length && <span className="git-count">{changeFiles.length}</span>}
			</button>
			<button type="button" role="tab" aria-selected={tab === "log"} disabled={resolvingConflict}
				onClick={() => chooseTab("log")}><HistoryOutlined/>提交历史</button>
		</div>
		<Tooltip title="刷新工作区">
			<Button size="small" type="text" aria-label="刷新工作区" disabled={busy}
				icon={<ReloadOutlined spin={changesLoading || logLoading}/>} onClick={refresh}/>
		</Tooltip>
		{tab === "log" && <Tooltip title={search ? "搜索时暂时隐藏分支图，清空搜索后可查看" : "显示提交之间的分叉与合并关系"}>
			<Flex align="center" gap={6} style={{flexShrink:0}}>
				<Text type="secondary" style={{fontSize:12}}>分支图</Text>
				<Switch size="small" aria-label="分支图" checked={showGraph} onChange={toggleGraph}/>
			</Flex>
		</Tooltip>}
		{tab === "changes" && <Dropdown trigger={["click"]} disabled={!workspaceReady || busy} menu={{
			items: [
				{key:"stash/push", label:"保存到 Stash", disabled:!caps.stashWrite || noChanges || operationActive, icon:<InboxOutlined/>},
				{key:"stash/manage", label:"管理 Stash", icon:<HistoryOutlined/>}
			],
			onClick: ({key}) => setAction(key === "stash/manage" ? key : "stash/push")
		}}>
			<Button size="small" type="text" aria-label="更多修改操作" title="更多修改操作 · Stash" icon={<EllipsisOutlined/>}/>
		</Dropdown>}
	</div>;

	const logPane = (
		<Flex className="git-split">
			<Flex vertical className="git-sidebar git-commit-list">
				{paneTabs}
				<Flex align="center" justify="space-between" className="git-commit-list-heading">
					<Segmented size="small" aria-label="提交历史范围" value={allBranches ? "all" : "current"}
						onChange={value => setAllBranches(value === "all")} options={[
							{value: "current", label: <Tooltip title="从当前 HEAD 回溯，包括已合并的提交"><span>当前分支</span></Tooltip>},
							{value: "all", label: <Tooltip title="显示所有本地分支、远程跟踪分支、标签等引用可追溯的提交"><span>所有分支</span></Tooltip>}
						]}/>
					<Text type="secondary" style={{fontSize: 12}}>已加载 {commits.length} 条</Text>
				</Flex>
				{pushNotice && <Text type="secondary" style={{fontSize: 12, padding: "0 12px 8px"}}>{pushNotice}</Text>}
				<Flex align="center" gap={6} style={{padding:"0 12px 10px"}}>
					<Select size="small" value={byAuthor ? "author" : "message"} onChange={value => setByAuthor(value === "author")}
						options={[{label:"说明", value:"message"}, {label:"作者", value:"author"}]} />
					<Input.Search style={{minWidth:0,flex:1}} size="small" defaultValue={search} placeholder={byAuthor ? "搜索提交作者" : "搜索标题或描述"} allowClear
						onSearch={value => setSearch(value.trim())} />
				</Flex>
				{baseCommit && <Flex align="center" gap={4} style={{padding:"0 8px 8px"}}>
					<Tag closable onClose={() => {setBaseCommit(undefined); if (comparison && selectedHash) void selectCommit(selectedHash);}}>
						起点 {shortHash(baseCommit.hash)}
					</Tag>
					<Button size="small" disabled={!selectedHash || selectedHash === baseCommit.hash} onClick={() => selectedHash && void selectCommit(selectedHash,baseCommit)}>与所选提交比较</Button>
				</Flex>}
				<div style={{flex: 1, minHeight: 0, overflowX: "hidden", overflowY: "auto"}}>
					{commits.length === 0 && !logLoading ? (
						<Empty style={{marginTop: 48}} description={repoId ? "没有提交记录" : "请先添加仓库"} />
					) : (
						commits.map((c,index) => (
							<button
								type="button"
								key={c.hash}
								onClick={() => void selectCommit(c.hash)}
								onContextMenu={(event) => openContextMenu(event, c)}
								className="git-commit-row"
								aria-pressed={c.hash === selectedHash}
								title={c.subject}
							>
								{graph[index] && <CommitLane row={graph[index]} lanes={lanes}/>}
								<span className="git-commit-content">
									<span className="git-commit-title">
										<span className="git-commit-subject">{c.subject}</span>
										<Unpushed target={pendingTarget(remoteData, c)}/>
									</span>
									{c.refs.length > 0 && <span className="git-commit-refs">
										{c.refs.map((r) => (
											<Tag key={r} color={r.startsWith("HEAD") ? "blue" : undefined} title={r}>
												{r.replace(/^HEAD -> /, "HEAD → ")}
											</Tag>
										))}
									</span>}
									<span className="git-commit-meta">
										<span className="git-commit-author" title={c.author}>{c.author}</span>
										<time dateTime={c.date}>{formatDate(c.date)}</time>
										<code title={c.hash}>{shortHash(c.hash)}</code>
									</span>
								</span>
							</button>
						))
					)}
				</div>
				{hasMore && <Flex justify="center" style={{padding:8}}>
					<Button type="text" size="small" loading={logLoading} onClick={loadEarlier}>加载更早的提交</Button>
				</Flex>}
			</Flex>
			<Flex vertical className="git-detail" gap={12}>
				{!selectedCommit ? <div className="git-landing">{logLoading ? <Spin/> :
					<Text type="secondary">{search ? "未找到匹配的提交" : "当前没有提交记录"}</Text>}</div> : <>
				<Flex align="center" gap={12}>
					<div className="git-summary">
						<span className="git-commit-title">
							<strong title={selectedCommit.subject}>{selectedCommit.subject}</strong>
							<Unpushed target={pendingTarget(remoteData, selectedCommit)} detail/>
						</span>
						<div>{selectedCommit.author} · {formatDate(selectedCommit.date)} · <Text code copyable={{text:selectedCommit.hash}}>{shortHash(selectedCommit.hash)}</Text></div>
					</div>
					<Button icon={<EllipsisOutlined/>} aria-label="更多提交操作" onClick={e => showCommitMenu(e,selectedCommit)}>更多操作</Button>
				</Flex>
				{selectedCommit.body && <div className="git-description">{selectedCommit.body}</div>}
				{comparison && selectedHash && <Flex align="center" gap={8}>
					<Text strong>比较 {shortHash(comparison.hash)} → {shortHash(selectedHash)}</Text>
					<Text type="secondary">{files.length} 个变更文件</Text>
					<Button size="small" onClick={() => void selectCommit(selectedHash)}>退出比较</Button>
				</Flex>}
				<div className="git-history-files">
					{filesLoading ? <Spin size="small"/> : files.length === 0 ? <Text type="secondary">没有文件变更</Text> :
						files.map(f => <button type="button" key={f.path} aria-pressed={f.path === selectedFile}
							onClick={() => void selectFile(selectedCommit.hash, f.path, comparison)}>
							<Tag color={f.status === "A" ? "green" : f.status === "D" ? "red" : "blue"}>{f.status}</Tag>
							<span>{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}</span>
						</button>)}
				</div>
				{selectedFile && <DiffView
					text={diff}
					loading={diffLoading}
					added={files.find((file) => file.path === selectedFile)?.status === "A"}
				/>}
				</>}
			</Flex>
		</Flex>
	);

	const changesPane = (
		<Flex className="git-split">
			<Flex vertical className="git-sidebar" data-clean={noChanges}>
				{paneTabs}
				{!operationActive && !!stagedFiles.length && <Flex vertical gap={8} style={{padding: 10, borderBottom: `1px solid ${token.colorBorderSecondary}`}}>
					{!!stagedFiles.length && <Radio.Group optionType="button" buttonStyle="solid" block value={stagedOnly} disabled={busy} onChange={e => {
						const staged = Boolean(e.target.value);
						setStagedOnly(staged);
						setChecked(staged ? stagedFiles : []);
						setSelectedChangePath(staged ? stagedFiles[0] : changeFiles[0]?.path);
					}} options={[{value:false, label:"工作区版本"}, {value:true, label:`已暂存版本 (${stagedFiles.length})`, disabled:!stagedFiles.length}]} />}
				</Flex>}
				<VirtualChanges key={JSON.stringify([repoId, worktreeParam])} files={changeFiles} checked={checked} setChecked={setChecked}
					selectedPath={selectedChangePath} onSelect={file => {
						if (resolvingConflict) return;
						if (stagedOnly && !file.staged && !operationActive) {setStagedOnly(false); setChecked([]);}
						if (!stagedOnly || file.staged || !operationActive) setSelectedChangePath(file.path);
					}} stagedOnly={stagedOnly} operationActive={operationActive} conflicts={conflicts}
					commitDisabled={!caps.commit || busy || !version} discardDisabled={!caps.restore || busy || !version}
					onDiscard={discard} workspaceReady={workspaceReady}/>
				{!noChanges && !revertState && !cherryPickState && !conflicts.length && <Flex vertical gap={8} className="git-compose">
					<Input
						value={commitTitle}
						placeholder="提交标题"
						disabled={!caps.commit || !repoId || degraded || committing}
						onChange={(e) => setCommitTitle(e.target.value)}
					/>
					<Input.TextArea
						value={commitBody}
						placeholder="提交描述（可选）"
						autoSize={{minRows:2, maxRows:4}}
						disabled={!caps.commit || !repoId || degraded || committing}
						onChange={(e) => setCommitBody(e.target.value)}
					/>
					<Button
						type="primary"
						block
						autoInsertSpace={false}
						loading={committing}
						disabled={!caps.commit || !repoId || !version || busy || degraded || Boolean(mergeState?.conflicts.length) || (!checked.length && !mergeState) || commitTitle.trim() === ""}
						onClick={() => void submitCommit()}
					>
						{mergeState ? `完成合并提交（${checked.length}）` : <span className="git-submit-label">{`提交到 ${branch} (${checked.length})`}</span>}
					</Button>
				</Flex>}
			</Flex>
			<Flex vertical className="git-detail">
			{!workspaceReady ? <div className="git-landing"><Spin/></div> : noChanges ? (
				<div className="git-landing git-clean">
					<div className="git-clean-mark"><CheckCircleOutlined/></div>
					<h2>工作区干净</h2>
					<Text type="secondary">当前分支 <Text strong>{branch}</Text> 没有未提交的修改</Text>
					{latestCommit && <button type="button" className="git-latest" onClick={() => {
						chooseTab("log");
						void selectCommit(latestCommit.hash);
					}}>
						<HistoryOutlined/><span>最近提交</span><code>{shortHash(latestCommit.hash)}</code>
						<strong title={latestCommit.subject}>{latestCommit.subject}</strong>
					</button>}
					<Flex justify="center" gap={10} wrap>
						<Button type="primary" icon={<HistoryOutlined/>} onClick={() => chooseTab("log")}>查看提交历史</Button>
						{access?.local && <Button icon={<FolderOpenOutlined/>} onClick={() => void reveal()}>打开仓库目录</Button>}
					</Flex>
				</div>
			) : repoId && selectedChangePath && conflicts.includes(selectedChangePath) ? <GitConflictEditor
				repoId={repoId}
				filePath={selectedChangePath}
				theirsLabel={revertState ? "撤销目标版本" : cherryPickState ? "拣选版本" : undefined}
				worktree={worktreeParam}
				drafts={conflictDrafts.current}
				onBusy={setResolvingConflict}
				onResolved={(state) => {
					setMergeState(state.merge);
					setRevertState(state.revert);
					setCherryPickState(state.cherryPick);
					const remaining = state.merge?.conflicts ?? state.revert?.conflicts ?? state.cherryPick?.conflicts ?? [];
					if (remaining.length) setSelectedChangePath(remaining[0]);
					else if (state.merge && !commitTitle.trim()) setCommitTitle("解决合并冲突");
					setReloadTick((n) => n + 1);
				}}
			/> : selectedChangePath ? <>
				<Flex className="git-file-heading" align="center" gap={8}>
					<FileTextOutlined/><Text strong ellipsis title={selectedChangePath}>{selectedChangePath}</Text>
					<Tag>{stagedOnly ? "已暂存版本" : "工作区版本"}</Tag>
				</Flex>
				{selectedChangeFile?.submodule ? <Flex vertical gap={12} style={{overflow:"auto"}}>
					<Flex align="center" gap={8} wrap>
						<Tag color="blue">子模块</Tag>
						{childRepo?.path === selectedChangePath && childRepo?.version === version &&
							<Button size="small" icon={<FolderOpenOutlined/>} loading={adding} disabled={scopeBusy}
								title="已登记的子模块会直接切换，否则会添加到仓库列表"
								onClick={() => openRepository(childRepo.root)}>打开子模块</Button>}
					</Flex>
					{submoduleBlock(selectedChangeFile.submodule) && <Alert type="warning" showIcon
						title={submoduleBlock(selectedChangeFile.submodule)}/>}
					{changeDiffLoading ? <Spin/> : <>
						<Text strong>{changeDiff.split("\n",1)[0] || "无法读取子模块，请刷新工作区"}</Text>
						{changeDiff.includes("\n") && <pre style={{whiteSpace:"pre-wrap", overflowWrap:"anywhere",
							fontSize:13, lineHeight:1.8, margin:0}}>{changeDiff.slice(changeDiff.indexOf("\n")+1)}</pre>}
					</>}
				</Flex> : <DiffView key={selectedChangePath} text={changeDiff} loading={changeDiffLoading}
					added={selectedChangeFile?.status === "A"}/>}
			</> : <div className="git-landing"><Text type="secondary">{large ? "点击文件查看差异" : "没有待预览的差异"}</Text></div>}
			</Flex>
		</Flex>
	);

	return (
		<Flex vertical className="git-workspace" style={{
			"--git-surface": token.colorBgContainer, "--git-fill": token.colorFillQuaternary,
			"--git-line": token.colorBorderSecondary, "--git-hover": token.colorFillTertiary,
			"--git-accent": token.colorPrimary, "--git-active": token.colorPrimaryBg,
			"--git-text": token.colorText, "--git-subtle": token.colorTextSecondary,
			"--git-green": token.colorSuccess, "--git-muted": token.colorTextTertiary
		} as React.CSSProperties}>
			{switchPrompt && <SwitchPrompt {...switchPrompt} busy={switching} disabled={branchDisabled}
				canStash={caps.stashWrite} canCommit={caps.commit} onCancel={() => setSwitchPrompt(undefined)}
				onSave={save => void switchTo(switchPrompt.target, {state:switchPrompt.state, save})}/>}
			<Modal open={!!trackRequest} title="创建跟踪分支并切换" okText="创建并切换" cancelText="取消"
				confirmLoading={switching} onCancel={() => {if (!switching) setTrackRequest(undefined);}}
				okButtonProps={{disabled: branchDisabled || !caps.switch || !trackName.trim() || duplicateName}}
				onOk={() => {if (trackRequest) void switchTo({branch:trackName.trim(), track:trackRequest});}}>
				<Flex vertical gap={8}>
					<span>新建本地分支，跟踪 <Text code>{trackRequest?.remote}/{trackRequest?.branch}</Text> 并切换到该分支。</span>
					<Input aria-label="本地分支名称" placeholder="本地分支名称" disabled={switching} value={trackName}
						status={duplicateName ? "error" : undefined} onChange={event => setTrackName(event.target.value)}/>
					{duplicateName && <Text type="danger">该本地分支已存在，请使用其他名称。</Text>}
				</Flex>
			</Modal>
			<header className="git-main-bar">
				<GitScopePicker label="当前仓库" value={repo?.name || "选择仓库"} icon={<FolderOutlined/>}
					badge={parent ? "子模块" : undefined}
					shortcuts={[
						...(parent ? [{title:"父仓库",items:[{
							name:"返回父仓库 · " + (repos.find(item => item.path === parent.root)?.name || parent.root.split(/[\\/]/).pop()),
							detail:"只切换仓库视图，保留当前版本",run:() => openRepository(parent.root)
						}]}] : []),
						...(navigation?.children.length ? [{title:"子模块", items:navigation.children.map(child => ({
							name:child.name, disabled:!child.root, detail:child.root ? "打开子模块" : "未初始化或目录不可用",
							run:() => {if (child.root) openRepository(child.root);}
						}))}] : [])
					]}
					options={repos.map(item => ({key:item.id, name:item.name, detail:item.path}))}
					selected={repoId} disabled={scopeBusy} onSelect={setRepoId}
					contextItems={({name, detail}) => [
						{key:"repo-name", label:"复制名称", onClick:() => void copyMenuText(name)},
						{key:"repo-path", label:"复制地址", onClick:() => {if (detail) void copyMenuText(detail);}}
					]}
					footer={showWorktreeSelect(worktreeCount) && <Flex vertical gap={4} style={{marginTop:8}}>
						<Text type="secondary">当前工作树</Text>
						<Select value={worktreePath ?? undefined} onChange={path => {if (repoId) setWorktree({repoId, path});}}
							options={worktrees.map(w => ({value:w.path, label:w.path, title:w.path}))}/>
					</Flex>}
					actions={[
						{label:"添加本地仓库", icon:<PlusOutlined/>, disabled:unavailable || adding, run:openPicker},
						{label:"克隆仓库", icon:<CloudDownloadOutlined/>, disabled:unavailable, run:() => setCloneRequested(true)},
						...(repo ? [
							...(access?.local ? [{label:"打开仓库目录", icon:<FolderOpenOutlined/>, disabled:!!pathIssue, run:() => void reveal()}] : []),
							{label:"复制仓库地址", icon:<CopyOutlined/>, run:() => void copyMenuText(repo.path)},
							{label:"重新定位仓库", icon:<FolderOpenOutlined/>, disabled:!caps.basic, run:openRelocation},
							{label:"从列表移除", icon:<DeleteOutlined/>, danger:true, run:confirmRemoval}
						] : [])
					]} />
				<GitScopePicker label="当前分支" value={repoId && !pathIssue ? branch : "未选择分支"} icon={<BranchesOutlined/>}
					shortcuts={parent ? [{title:"父仓库指定版本", items:[{
						name:pinned ? pinned.slice(0,12) : "父仓库尚未提交该子模块",
						detail:atPinned ? "正在查看该版本" : pinned ? "返回指定版本" : undefined,
						disabled:!pinned || atPinned || !caps.switch || !currentHead, run:() => void returnToVersion()
					}]}] : undefined}
					options={branches.map(name => ({key:name, name, upstream:upstreams.get(name)}))}
					onOpenChange={setBranchPickerOpen} remoteBranches={remoteData?.branches ?? []} onRemoteSelect={selectRemote}
					selectionDisabled={!caps.switch} disabled={branchDisabled} selected={currentBranch}
					onSelect={name => void switchTo({branch:name})}
					remoteContextItems={(item, closePicker) => {
						const url = remoteData?.remotes.find(entry => entry.name === item.remote)?.url;
						return [
							{key:"copy", label:"复制名称", onClick:() => void copyMenuText(item.branch)},
							{key:"switch", label:"切换到此分支", disabled:branchDisabled || !caps.switch ||
								trackedLocal(item, remoteData?.tracking ?? [], currentBranch) === currentBranch,
								onClick:() => {closePicker(); selectRemote(item);}},
							{key:"merge", label:"合并到当前分支（" + currentBranch + "）",
								disabled:branchDisabled || listingTooLarge || !caps.merge || !currentBranch || degraded,
								onClick:() => {
									if (!repoId || !currentBranch) return;
									closePicker();
									setMergeRequest({source:item.branch, remoteSource:item, target:currentBranch, repoId, worktree:worktreeParam});
								}},
							{key:"track", label:"设置分支跟踪", disabled:branchDisabled || !url,
								onClick:() => {closePicker(); setTracking(item.remote + "/" + item.branch);}},
							{key:"delete", label:"删除远程分支", danger:true, disabled:branchDisabled || !url,
								onClick:() => {closePicker(); if (url) void deleteRemote(item, url);}}
						];
					}}
					contextItems={({name}, closePicker) => [
						{key:"copy", label:"复制名称", onClick:() => void copyMenuText(name)},
						name !== currentBranch ? {
							key:"merge", label:`合并到当前分支${currentBranch ? `（${currentBranch}）` : ""}`,
							disabled:listingTooLarge || !caps.merge || !repoId || !currentBranch || degraded || busy || operationActive,
							onClick:() => {
								if (!repoId || !currentBranch) return;
								closePicker();
								setMergeRequest({source:name, target:currentBranch, repoId, worktree:worktreeParam});
							}
						} : null,
						{key:"rename", label:"重命名分支", disabled:branchDisabled,
							onClick:() => {closePicker(); setBranchSource(name); setAction("branches/rename");}},
						{key:"delete", label:"删除分支", danger:true, disabled:branchDisabled || branches.length < 2 || name === currentBranch,
							onClick:() => {closePicker(); setBranchSource(name); setAction("branches/delete");}}
					]}
					actions={[
						{label:"创建分支", icon:<PlusOutlined/>, run:() => setAction("branches/create")},
						{label:"分支跟踪", icon:<BranchesOutlined/>, disabled:!remoteData?.remotes.length, run:() => setTracking("")},
						{label:"合并到当前分支", icon:<MergeOutlined/>, disabled:listingTooLarge || !caps.merge || !currentBranch || branches.length < 2, run:() => {
							if (repoId && currentBranch) setMergeRequest({source:"", target:currentBranch, repoId, worktree:worktreeParam});
						}},
						{label:"重命名分支", icon:<EditOutlined/>, run:() => setAction("branches/rename")},
						{label:"复制分支名称", icon:<CopyOutlined/>, disabled:!currentBranch, run:() => void copyMenuText(branch)},
						{label:"删除分支", icon:<DeleteOutlined/>, disabled:branches.length < 2, danger:true, run:() => setAction("branches/delete")}
					]} />
				<div className="git-sync-area">
					{!unavailable && access && <GitRemote ref={remoteHandle} onOpenCredentials={() => setCredentialsOpen(true)} onOpenBranches={() => setTracking("")}
						snapshot={pathIssue ? undefined : remoteData} onBranches={setRemoteSnapshot} access={access} repoId={pathIssue ? null : repoId} worktree={worktreeParam} revision={reloadTick + refsTick + credentialRevision} onRefresh={refresh}
						onCloned={id => void loadRepos(id)} disabled={busy || (!pathIssue && (operationActive || degraded || !!workspaceError))}
						cloneRequested={cloneRequested} onCloneHandled={() => setCloneRequested(false)} onBusyChange={setSyncing}/>}
					<Button type="text" aria-label="Git 环境" title={environment.tool ? "Git " + environment.tool.version + " · 管理环境" : "Git 环境"}
						disabled={busy} icon={<SettingOutlined/>} onClick={manageGit}>Git 环境</Button>
				</div>
			</header>
			{credentialsOpen && <GitCredentialsSettings close={() => {setCredentialsOpen(false); setCredentialRevision(v => v + 1);}}/>}
			{tracking !== undefined && remoteData && <GitTracking snapshot={remoteData} current={currentBranch}
				upstream={currentBranch ? upstreams.get(currentBranch) : undefined} initial={tracking || undefined}
				locals={branches} busy={syncing} close={() => setTracking(undefined)} submit={submitRemote}/>}
			<GitEnvironmentManager environment={environment} onChange={refresh}/>
			{large && !workspaceError && <Alert type="warning" showIcon
				title={`大工作区 · ${changeFiles.length} 项变更，每批最多提交 2000 项。切换分支会检查覆盖风险并保留未跟踪文件。`}/>}
			{!unavailable && unsupported && <Alert type="warning" showIcon
				title={"当前 Git 不支持" + unsupported + "。可在「Git 环境」中切换版本。"}/>}
			<div className="git-task-actions">
				<GitOperations repoId={unavailable ? null : repoId} worktree={worktreeParam} onRefresh={refresh} requested={action === "stash/manage" ? undefined : action}
					disabled={busy || unavailable || Boolean(mergeState || revertState) || (action === "stash/push" && !caps.stashWrite) || (!!pickHash && !caps.cherryPick)} cherryPick={cherryPickState}
					initialSource={branchSource} deleteRemote={removeRemoteBranch} remoteData={remoteData} commitHash={pickHash}
					onHandled={() => {setPickHash(undefined); setAction(undefined); setBranchSource(undefined);}} />
			</div>
			{repoId && action === "stash/manage" && <GitStash revision={stashTick} key={JSON.stringify([repoId, worktreeParam])}
				repoId={repoId} worktree={worktreeParam} disabled={busy || unavailable || !caps.stashWrite} canApply={caps.stashApply}
				onClose={() => setAction(undefined)} onRefresh={refresh}/>}
			{!unavailable && cherryPickState && <Alert type="warning" showIcon message={cherryPickState.conflicts.length ? "Cherry-pick 存在冲突，请选择冲突文件并保存解决结果" : "冲突已处理，可以继续 Cherry-pick"} />}
			{!unavailable && mergeState && (
				<Alert
					type="warning"
					showIcon
					message={mergeState.conflicts.length ? "合并存在冲突" : "合并尚未完成"}
					description={mergeState.conflicts.length
						? `冲突文件：${mergeState.conflicts.join("、")}。点击左侧冲突文件，在工具内处理并保存，全部解决后即可提交。`
						: `已解决所有冲突，将提交全部 ${checked.length} 个已暂存文件。未暂存的修改会保留在工作区。`}
					action={
						<Popconfirm title="中止此次合并？" description="会放弃此次合并及冲突处理中的修改。" onConfirm={() => void abortCurrentMerge()}>
							<Button loading={merging} disabled={resolvingConflict}>中止合并</Button>
						</Popconfirm>
					}
				/>
			)}
			{!unavailable && revertState && <Alert type="warning" showIcon
				message={revertState.conflicts.length ? "撤销提交存在冲突" : "撤销提交尚未完成"}
				description={revertState.conflicts.length
					? `正在撤销 ${shortHash(revertState.commit)}。冲突文件：${revertState.conflicts.join("、")}。点击文件，在三栏编辑器中处理并保存后继续撤销。`
					: revertState.empty ? "解决结果与当前版本相同，没有需要撤销的改动。请中止此次撤销。"
					: `正在撤销 ${shortHash(revertState.commit)}。冲突已处理，点击继续撤销生成新的撤销提交。`}
				action={<Flex gap={8}>
					<Button type="primary" loading={merging} disabled={Boolean(revertState.conflicts.length) || revertState.empty || resolvingConflict || changesLoading} onClick={() => void finishRevert("continue")}>继续撤销提交</Button>
					<Popconfirm title="中止此次撤销？" description="会放弃此次撤销和冲突处理中的修改，恢复撤销前的状态。" onConfirm={() => void finishRevert("abort")}>
						<Button disabled={merging || resolvingConflict}>中止撤销</Button>
					</Popconfirm>
				</Flex>}
			/>}
			{unavailable ? <div className="git-landing">
				{!environment.state && !environment.error ? <Spin/> : <>
					<SettingOutlined className="git-status-mark"/>
					<h2>{environment.error || (environment.state?.selected ? "指定的 Git 不可用" : "服务端未检测到可用的 Git")}</h2>
					<Text type="secondary">{environment.state?.canManage && isLocalRunnerService()
						? "打开 Git 环境，重新检测、选择已有安装或在线下载 Git。"
						: "可重新检测 Git。如果仍然不可用，请联系服务所在电脑的 root 配置 Git。"}</Text>
					<Button type="primary" onClick={manageGit}>打开 Git 环境</Button>
				</>}
			</div> : !repoId ? <div className="git-landing">
				{reposLoading ? <Spin/> : <>
					<FolderOpenOutlined className="git-status-mark"/>
					<h2>打开 Git 仓库</h2>
					<Text type="secondary">从当前服务所在的电脑添加已有仓库，或从远端克隆。</Text>
					<Flex gap={10} wrap justify="center">
						<Button type="primary" icon={<PlusOutlined/>} loading={adding} onClick={openPicker}>添加本地仓库</Button>
						<Button icon={<CloudDownloadOutlined/>} onClick={() => setCloneRequested(true)}>克隆仓库</Button>
					</Flex>
				</>}
			</div> : pathIssue && repo ? <div className="git-landing git-location-error">
				<FolderOpenOutlined style={{fontSize:42, color:token.colorTextSecondary}}/>
				<h2>{pathIssue === "missing" ? "找不到仓库目录" : "没有权限访问仓库目录"}</h2>
				<Text type="secondary">{pathIssue === "missing"
					? "目录可能已改名、移动或删除。如果仓库在外接磁盘上，请连接后重试。"
					: "请检查 Git 服务对该目录的访问权限，恢复权限后重试。"}</Text>
				<Text code copyable>{displayPath(repo.path)}</Text>
				<Flex gap={10} wrap justify="center">
					<Button type="primary" disabled={scopeBusy} onClick={openRelocation}>重新定位仓库</Button>
					<Button disabled={scopeBusy} onClick={refresh}>重试</Button>
				</Flex>
				<Button type="text" disabled={scopeBusy} onClick={confirmRemoval}>从列表中移除</Button>
				<details><summary>错误详情</summary>{workspaceError}</details>
			</div> : workspaceError ? <div className="git-landing">
				<Text type="danger">{workspaceError}</Text>
				{workspaceError.startsWith("工作区过大") && <Text type="secondary">已暂停自动刷新。请检查依赖、构建产物和运行数据的忽略规则，避免将它们提交或存入 Stash。</Text>}
				<Flex gap={10} wrap>
					<Button disabled={busy} onClick={refresh}>重试</Button>
				</Flex>
			</div> : tab === "changes" ? changesPane : logPane}

			<Dropdown
				open={Boolean(contextMenu)}
				onOpenChange={(open) => {if (!open) setContextMenu(null);}}
				trigger={["contextMenu"]}
				menu={{items: contextMenuItems, onClick: ({key}) => void handleContextAction(key)}}
			>
				<span style={{position: "fixed", left: contextMenu?.x ?? 0, top: contextMenu?.y ?? 0, width: 1, height: 1, pointerEvents: "none"}} />
			</Dropdown>

			<Modal title="重置当前分支" open={Boolean(resetRequest)} okText={resetMode === "hard" ? "丢弃改动并重置" : "重置分支"} cancelText="取消"
				confirmLoading={merging} closable={!merging} cancelButtonProps={{disabled: merging}}
				okButtonProps={{danger: resetMode === "hard", disabled: changesLoading || operationActive || (resetMode === "hard" && !hardResetConfirmed)}}
				onCancel={() => {if (!merging) setResetRequest(null);}} onOk={() => void confirmReset()} width={580}>
				<p>将本地分支 <Text code>{resetRequest?.guard.branch}</Text> 从 <Text code>{resetRequest && shortHash(resetRequest.guard.head)}</Text> 指向：</p>
				<p><Text code>{resetRequest && shortHash(resetRequest.commit.hash)}</Text> {resetRequest?.commit.subject}</p>
				<Radio.Group value={resetMode} disabled={merging} onChange={(event) => {setResetMode(event.target.value); setHardResetConfirmed(false);}} style={{width: "100%"}}>
					<Flex vertical gap={14}>
						<Radio value="soft"><Text strong>Soft · 保留暂存区和工作区</Text><br /><Text type="secondary">只移动分支指针，回退的提交改动保留在暂存区。</Text></Radio>
						<Radio value="mixed"><Text strong>Mixed · 保留工作区（默认）</Text><br /><Text type="secondary">重置暂存区，保留文件内容；改动会显示在“当前修改”中。</Text></Radio>
						<Radio value="hard"><Text strong>Hard · 恢复目标版本</Text><br /><Text type="secondary">同时重置暂存区和工作区，丢弃已跟踪文件的本地改动。</Text></Radio>
					</Flex>
				</Radio.Group>
				<p><Text type="secondary">只重置本地当前分支，不生成新提交，也不会推送远程。其他分支保持不变。</Text></p>
				{resetMode === "hard" && <Flex vertical gap={10}>
					<Alert type="warning" showIcon message="Hard 会丢弃已跟踪文件的本地改动" description="未提交的内容无法通过提交记录恢复。同名未跟踪文件阻碍恢复时，工具会阻止操作，请先备份或移走文件。" />
					<Checkbox checked={hardResetConfirmed} disabled={merging} onChange={(event) => setHardResetConfirmed(event.target.checked)}>我确认丢弃已跟踪文件的本地改动</Checkbox>
				</Flex>}
			</Modal>

			<Modal title="撤销提交" open={Boolean(revertRequest)} okText="生成撤销提交" cancelText="取消"
				confirmLoading={merging} closable={!merging} cancelButtonProps={{disabled: merging}}
				okButtonProps={{disabled: changesLoading || changeFiles.length > 0 || operationActive}}
				onCancel={() => {if (!merging) setRevertRequest(null);}} onOk={() => void confirmRevert()}>
				<p>在分支 <Text code>{revertRequest?.guard.branch}</Text> 撤销以下提交：</p>
				<p><Text code>{revertRequest && shortHash(revertRequest.commit.hash)}</Text> {revertRequest?.commit.subject}</p>
				<p>将生成一条新的撤销提交，保留已有提交记录。发生冲突时可在工具内处理或中止撤销。</p>
				{revertRequest && revertRequest.commit.parents.length > 1 && <Alert type="info" showIcon message="这是合并提交，将相对于第一个父提交撤销其引入的改动。" />}
				{changeFiles.length > 0 && <Alert type="warning" showIcon message="请先提交未提交修改后再撤销。" />}
			</Modal>

			<Modal
				title="合并分支"
				open={Boolean(mergeRequest)}
				okText="确认合并"
				cancelText="取消"
				confirmLoading={merging}
				okButtonProps={{disabled: !caps.merge || !mergeRequest?.source || changeFiles.length > 0}}
				cancelButtonProps={{disabled: merging}}
				closable={!merging}
				onCancel={() => {if (!merging) setMergeRequest(null);}}
				onOk={() => void mergeSelectedBranch()}
			>
				<p>选择要合并到 <Text code>{mergeRequest?.target}</Text> 的分支</p>
				{mergeRequest?.remoteSource ? <Alert type="info" showIcon
					title={mergeRequest.remoteSource.remote + "/" + mergeRequest.source}
					description={"使用上次抓取的提交 " + mergeRequest.remoteSource.hash.slice(0, 10) + "，不会切换或创建本地分支。"} />
					: <Select style={{width:"100%"}} showSearch placeholder="选择来源分支" disabled={merging}
					value={mergeRequest?.source || undefined}
					options={branches.filter(b => b !== mergeRequest?.target).map(b => ({label:b, value:b}))}
					onChange={source => setMergeRequest(prev => prev && {...prev, source})} />}
				<p>当前分支将包含两个分支的改动。出现冲突时会保留现场供处理，可中止合并。</p>
				{changeFiles.length > 0 && <Alert type="warning" showIcon message="请先提交未提交修改，或暂存到 Stash 后再合并。" />}
			</Modal>

			{preview && relocating && <Modal
				open title={preview.existingId ? "该仓库已在列表中" : "更新仓库目录"}
				okText={preview.existingId ? "切换到已有仓库" : "确认更新"}
				cancelText="重新选择" confirmLoading={adding}
				onCancel={() => {if (!adding) {setPreview(undefined); setPickerOpen(true);}}}
				onOk={confirmRelocation}>
				<Flex vertical gap="middle" style={{overflowWrap:"anywhere"}}>
					<Text>原目录 <Text code>{displayPath(relocating.path)}</Text></Text>
					<Text>新目录 <Text code>{displayPath(preview.path)}</Text></Text>
					{preview.existingId ? <Text>切换后会保留原仓库的登记信息。</Text> : <>
						{preview.remoteChanged
							? <Alert type="warning" showIcon title="远端地址与原仓库不同，请确认选中了正确的仓库。"/>
							: <Text type="success"><CheckCircleOutlined/> 已检测到有效的 Git 仓库</Text>}
						{relocating.name !== preview.name && <Checkbox checked={syncName} onChange={e => setSyncName(e.target.checked)}>
							同步更新仓库名称为「{preview.name}」
						</Checkbox>}
						<Text type="secondary">仅更新仓库登记信息，不会移动或修改磁盘上的仓库文件。</Text>
					</>}
				</Flex>
			</Modal>}
			<Modal
				title={relocating ? "重新定位仓库" : "选择服务端 Git 仓库目录"}
				open={pickerOpen}
				onCancel={() => {if (!adding) {setPickerOpen(false); setRelocating(undefined);}}}
				onOk={() => void confirmDirectory(browse?.path)}
				okText={relocating ? "选择当前目录" : "添加当前目录"}
				confirmLoading={adding}
				okButtonProps={{disabled: pickerLoading || !browse || !browse.path || directory !== browse.path}}
				width={560}
				destroyOnHidden
			>
				<Flex vertical gap="small">
					{relocating && <Text>原目录 <Text code>{displayPath(relocating.path)}</Text></Text>}
					<Text type="secondary">仅浏览当前 Git 服务所在机器的目录。App 使用内置服务时，目录位于本机。</Text>
					<Flex align="center" gap="small" wrap>
						<Button
							size="small"
							icon={<UpOutlined />}
							disabled={browse?.parent === null || pickerLoading}
							onClick={() =>
								void loadBrowse(browse?.parent === "" ? undefined : browse?.parent || undefined)
							}
						>
							上级
						</Button>
						<Input.Search style={{flex: 1, minWidth: 200}} aria-label="服务端目录绝对路径"
							placeholder="输入服务端目录绝对路径" enterButton="进入" value={directory}
							disabled={pickerLoading} onChange={event => setDirectory(event.target.value)}
							onSearch={value => {
								const path = value.trim().replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, "");
								if (!/^(?:[A-Za-z]:[\\/]|\/(?!\/))/.test(path)) {
									message.warning("请填写服务端目录绝对路径");
									return;
								}
								void loadBrowse(path);
							}}/>
					</Flex>
					<Spin spinning={pickerLoading || adding}>
						<List
							size="small"
							bordered
							style={{maxHeight: 360, overflow: "auto"}}
							locale={{emptyText: "没有子目录"}}
							dataSource={browse?.entries || []}
							renderItem={(item) => (
								<List.Item style={{cursor: "pointer"}} onClick={() => void loadBrowse(item.path)}>
									<Flex align="center" gap={8}>
										<FolderOutlined style={{color: "#faad14"}} />
										<Text>{item.name}</Text>
									</Flex>
								</List.Item>
							)}
						/>
					</Spin>
				</Flex>
			</Modal>
		</Flex>
	);
}
