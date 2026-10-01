import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {
	Alert,
	Button,
	Empty,
	Flex,
	Input,
	List,
	Modal,
	Popconfirm,
	Select,
	Spin,
	Switch,
	Tabs,
	Tag,
	Typography,
	message,
	theme
} from "antd";
import {
	FolderOutlined,
	PlusOutlined,
	ReloadOutlined,
	UpOutlined
} from "@ant-design/icons";
import gitApi, {
	type GitCommit,
	type GitFileChange,
	type GitRepo,
	type GitWorktree
} from "../http/git.ts";
import localFiles, {type HostFsBrowseResult} from "../http/localFiles.ts";
import {
	branchLabel,
	nextSkip,
	parseSideBySideDiff,
	showWorktreeSelect,
	type GitMainTab,
	type SideBySideRow
} from "../components/git/gitLogModel.ts";
import {highlightDiffSides} from "../components/git/diffHighlightLoader.ts";
import type {HighlightLine} from "../components/git/diffHighlight.ts";
import "../components/git/diffHighlight.css";

const {Text} = Typography;

const DEGRADED_TEXT = "当前没有本机 Git，只能查看历史。未提交修改、切换分支、Stash、三方合并和 SSH 需要安装本机 Git。";
const LANE_COLORS = ["#1677ff", "#52c41a", "#fa8c16", "#eb2f96", "#722ed1", "#13c2c2", "#faad14", "#f5222d"];
const DIFF_BEFORE_BG = "rgba(180, 60, 70, 0.22)";
const DIFF_AFTER_BG = "rgba(40, 130, 70, 0.22)";
const DIFF_EMPTY_BG = "rgba(255, 255, 255, 0.04)";
const DIFF_LINE_HEIGHT = 20;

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
	const diff = text.length > 0 ? parseSideBySideDiff(text) : null;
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
				minHeight: 200,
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

function shortHash(hash: string): string {
	return hash.slice(0, 7);
}

function formatDate(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export default function GitPage() {
	const {token} = theme.useToken();
	const [tab, setTab] = useState<GitMainTab>("changes");

	const [repos, setRepos] = useState<GitRepo[]>([]);
	const [reposLoading, setReposLoading] = useState(false);
	const [repoId, setRepoId] = useState<string | null>(null);

	const [overviewRepoId, setOverviewRepoId] = useState<string | null>(null);
	const [degraded, setDegraded] = useState(false);
	const [worktrees, setWorktrees] = useState<GitWorktree[]>([]);
	const [worktreePath, setWorktreePath] = useState<string | null>(null);
	const [reloadTick, setReloadTick] = useState(0);

	const [allBranches, setAllBranches] = useState(false);
	const [commits, setCommits] = useState<GitCommit[]>([]);
	const [skip, setSkip] = useState(0);
	const [hasMore, setHasMore] = useState(false);
	const [logLoading, setLogLoading] = useState(false);

	const [selectedHash, setSelectedHash] = useState<string | null>(null);
	const [files, setFiles] = useState<GitFileChange[]>([]);
	const [filesLoading, setFilesLoading] = useState(false);
	const [selectedFile, setSelectedFile] = useState<string | null>(null);
	const [diff, setDiff] = useState("");
	const [diffLoading, setDiffLoading] = useState(false);

	const [branches, setBranches] = useState<string[]>([]);
	const [currentBranch, setCurrentBranch] = useState<string | null>(null);
	const [switching, setSwitching] = useState(false);
	const [changeFiles, setChangeFiles] = useState<GitFileChange[]>([]);
	const [changesLoading, setChangesLoading] = useState(false);
	const [selectedChangePath, setSelectedChangePath] = useState<string | null>(null);
	const [changeDiff, setChangeDiff] = useState("");
	const [changeDiffLoading, setChangeDiffLoading] = useState(false);
	const [commitTitle, setCommitTitle] = useState("");
	const [commitBody, setCommitBody] = useState("");
	const [committing, setCommitting] = useState(false);

	const [pickerOpen, setPickerOpen] = useState(false);
	const [pickerLoading, setPickerLoading] = useState(false);
	const [browse, setBrowse] = useState<HostFsBrowseResult | null>(null);
	const [adding, setAdding] = useState(false);

	// Monotonic tokens: a slower, older response must never overwrite a newer one.
	const overviewSeq = useRef(0);
	const logSeq = useRef(0);
	const filesSeq = useRef(0);
	const diffSeq = useRef(0);
	const workspaceSeq = useRef(0);
	const changeDiffSeq = useRef(0);

	const laneWidth = useMemo(
		() => (commits.reduce((m, c) => Math.max(m, c.lane, ...c.parentLanes), 0) + 1) * 16,
		[commits]
	);
	const worktreeCount = worktrees.length;
	const activeWorktree = useMemo(
		() => worktrees.find((w) => w.path === worktreePath) ?? worktrees[0] ?? null,
		[worktrees, worktreePath]
	);
	// Only pass ?worktree= when the user can actually pick one.
	const worktreeParam = showWorktreeSelect(worktreeCount) ? (worktreePath ?? undefined) : undefined;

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
		setSkip(0);
		setHasMore(false);
		setLogLoading(false);
		setSelectedHash(null);
		setFiles([]);
		setSelectedFile(null);
		setDiff("");
	}, []);

	// Overview: worktrees + degraded flag, per repository.
	useEffect(() => {
		const seq = ++overviewSeq.current;
		setOverviewRepoId(null);
		resetLog();
		if (!repoId) {
			setWorktrees([]);
			setWorktreePath(null);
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
				setWorktreePath((prev) =>
					data.worktrees.some((w) => w.path === prev) ? prev : (data.worktrees[0]?.path ?? null)
				);
				setOverviewRepoId(repoId);
			} else {
				setWorktrees([]);
				setWorktreePath(null);
				setDegraded(false);
				message.error(res.message || "读取仓库信息失败");
			}
		})();
	}, [repoId, reloadTick, resetLog]);

	const fetchLog = useCallback(
		async (fromSkip: number) => {
			if (!repoId) return;
			const seq = ++logSeq.current;
			setLogLoading(true);
			try {
				const res = await gitApi.getLog(repoId, {
					worktree: worktreeParam,
					all: allBranches,
					skip: fromSkip
				});
				if (seq !== logSeq.current) return;
				if (res.code === 200 && res.result) {
					const page = res.result;
					setCommits((prev) => (fromSkip === 0 ? page.commits : [...prev, ...page.commits]));
					setSkip(fromSkip);
					setHasMore(page.hasMore);
				} else {
					message.error(res.message || "读取提交记录失败");
				}
			} finally {
				if (seq === logSeq.current) setLogLoading(false);
			}
		},
		[repoId, worktreeParam, allBranches]
	);

	// (Re)load from the first page whenever repo / worktree / all-branches changes.
	useEffect(() => {
		if (!repoId || overviewRepoId !== repoId) return;
		resetLog();
		void fetchLog(0);
	}, [repoId, overviewRepoId, worktreeParam, allBranches, fetchLog, resetLog]);

	useEffect(() => {
		if (!repoId || overviewRepoId !== repoId) return;
		if (degraded) {
			setBranches([]);
			setCurrentBranch(null);
			setChangeFiles([]);
			setSelectedChangePath(null);
			setChangeDiff("");
			return;
		}
		const seq = ++workspaceSeq.current;
		setChangesLoading(true);
		void (async () => {
			try {
				const [branchRes, changeRes] = await Promise.all([
					gitApi.listBranches(repoId, worktreeParam),
					gitApi.getChanges(repoId, worktreeParam)
				]);
				if (seq !== workspaceSeq.current) return;
				if (branchRes.code === 200 && branchRes.result && Array.isArray(branchRes.result.branches)) {
					setBranches(branchRes.result.branches);
					setCurrentBranch(branchRes.result.current);
				} else {
					message.error(branchRes.message || "读取分支失败");
				}
				if (changeRes.code === 200 && Array.isArray(changeRes.result)) {
					const files = changeRes.result;
					setChangeFiles(files);
					setSelectedChangePath((prev) =>
						prev && files.some((file) => file.path === prev) ? prev : (files[0]?.path ?? null)
					);
				} else {
					message.error(changeRes.message || "读取未提交修改失败");
				}
			} finally {
				if (seq === workspaceSeq.current) setChangesLoading(false);
			}
		})();
	}, [repoId, overviewRepoId, worktreeParam, degraded, reloadTick]);

	useEffect(() => {
		if (!repoId || !selectedChangePath || degraded) {
			setChangeDiff("");
			setChangeDiffLoading(false);
			return;
		}
		const seq = ++changeDiffSeq.current;
		const path = selectedChangePath;
		setChangeDiffLoading(true);
		void (async () => {
			try {
				const res = await gitApi.getChangeDiff(repoId, path, worktreeParam);
				if (seq !== changeDiffSeq.current) return;
				if (res.code === 200 && typeof res.result === "string") setChangeDiff(res.result);
				else if (res.code === 200) setChangeDiff("");
				else message.error(res.message || "读取未提交差异失败");
			} finally {
				if (seq === changeDiffSeq.current) setChangeDiffLoading(false);
			}
		})();
	}, [repoId, selectedChangePath, worktreeParam, degraded, reloadTick]);

	const switchTo = useCallback(
		async (branch: string) => {
			if (!repoId || branch === currentBranch) return;
			setSwitching(true);
			try {
				const res = await gitApi.switchBranch(repoId, branch, worktreeParam);
				if (res.code === 200 && res.result) {
					setCurrentBranch(res.result.current);
					setBranches(res.result.branches);
					setReloadTick((n) => n + 1);
				} else {
					message.error(res.message || "切换分支失败");
				}
			} finally {
				setSwitching(false);
			}
		},
		[repoId, currentBranch, worktreeParam]
	);

	const selectFile = useCallback(
		async (hash: string, path: string) => {
			if (!repoId) return;
			setSelectedFile(path);
			setDiff("");
			const seq = ++diffSeq.current;
			setDiffLoading(true);
			try {
				const res = await gitApi.getFileDiff(repoId, hash, path, worktreeParam);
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
		async (hash: string) => {
			if (!repoId) return;
			setSelectedHash(hash);
			setSelectedFile(null);
			setDiff("");
			setFiles([]);
			diffSeq.current++;
			setDiffLoading(false);
			const seq = ++filesSeq.current;
			setFilesLoading(true);
			try {
				const res = await gitApi.getCommitFiles(repoId, hash, worktreeParam);
				if (seq !== filesSeq.current) return;
				if (res.code === 200 && res.result) {
					setFiles(res.result);
					if (res.result[0]) void selectFile(hash, res.result[0].path);
				} else {
					message.error(res.message || "读取文件列表失败");
				}
			} finally {
				if (seq === filesSeq.current) setFilesLoading(false);
			}
		},
		[repoId, worktreeParam, selectFile]
	);

	const loadEarlier = () => {
		const next = nextSkip(skip, hasMore);
		if (next === null) return;
		void fetchLog(next);
	};

	const loadBrowse = useCallback(async (dirPath?: string) => {
		setPickerLoading(true);
		try {
			const res = await localFiles.browseHostFs(dirPath);
			if (res.code === 200 && res.result) {
				setBrowse(res.result);
			} else {
				message.error(res.message || "无法浏览目录");
			}
		} finally {
			setPickerLoading(false);
		}
	}, []);

	const openPicker = () => {
		setBrowse(null);
		setPickerOpen(true);
		void loadBrowse();
	};

	const confirmAdd = async () => {
		if (!browse || browse.path === "") {
			message.warning("请进入具体目录后再选择（不能选盘符根列表）");
			return;
		}
		setAdding(true);
		try {
			const res = await gitApi.addRepo({path: browse.path});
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

	const submitCommit = async () => {
		if (!repoId || committing) return;
		const title = commitTitle.trim();
		if (!title) {
			message.warning("请填写标题");
			return;
		}
		if (changeFiles.length === 0) {
			message.warning("没有可提交的修改");
			return;
		}
		setCommitting(true);
		try {
			const res = await gitApi.commitChanges(repoId, {title, description: commitBody}, worktreeParam);
			if (res.code === 200) {
				setCommitTitle("");
				setCommitBody("");
				setReloadTick((n) => n + 1);
				message.success("已提交");
			} else {
				message.error(res.message || "提交失败");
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

	const selectedCommit = commits.find((c) => c.hash === selectedHash) ?? null;

	const logPane = (
		<Flex gap={12} style={{flex: 1, minHeight: 0}}>
			<Flex vertical style={{flex: "1 1 0", minWidth: 0, maxWidth: "16.5%", border: "1px solid #f0f0f0", borderRadius: 6}}>
				<div style={{flex: 1, minHeight: 0, overflowX: "hidden", overflowY: "auto"}}>
					{commits.length === 0 && !logLoading ? (
						<Empty style={{marginTop: 48}} description={repoId ? "没有提交记录" : "请先添加仓库"} />
					) : (
						commits.map((c) => (
							<div
								key={c.hash}
								onClick={() => void selectCommit(c.hash)}
								style={{
									display: "flex",
									flexWrap: "wrap",
									alignItems: "center",
									gap: 8,
									padding: "4px 8px",
									minWidth: 0,
									cursor: "pointer",
									background: c.hash === selectedHash ? token.colorPrimaryBg : undefined
								}}
							>
								<span style={{display: "inline-block", width: laneWidth, flexShrink: 0}}>
									<span
										style={{
											display: "inline-block",
											marginLeft: c.lane * 16,
											width: 10,
											height: 10,
											borderRadius: "50%",
											background: LANE_COLORS[c.lane % LANE_COLORS.length]
										}}
									/>
								</span>
								<Text ellipsis style={{flex: 1, minWidth: 0}} title={c.subject}>
									{c.subject}
								</Text>
								{c.refs.map((r) => (
									<Tag key={r} style={{margin: 0}}>
										{r}
									</Tag>
								))}
								<Text type="secondary" style={{flexShrink: 0}}>
									{c.author}
								</Text>
								<Text type="secondary" style={{flexShrink: 0}}>
									{formatDate(c.date)}
								</Text>
								<Text code style={{flexShrink: 0}}>
									{shortHash(c.hash)}
								</Text>
							</div>
						))
					)}
				</div>
				<Flex justify="center" style={{padding: 8, borderTop: "1px solid #f0f0f0"}}>
					<Button
						size="small"
						loading={logLoading}
						disabled={nextSkip(skip, hasMore) === null}
						onClick={loadEarlier}
					>
						更早
					</Button>
				</Flex>
			</Flex>
			<Flex vertical gap={12} style={{flex: "2 1 0", minWidth: 0}}>
				<Flex gap={12} style={{height: 220, flexShrink: 0, minHeight: 0}}>
					<List
						loading={filesLoading}
						size="small"
						bordered
						style={{flex: 1, minWidth: 0, height: "100%", overflow: "auto"}}
						locale={{emptyText: selectedHash ? "没有文件变更" : "选择一个提交"}}
						dataSource={files}
						renderItem={(f) => (
							<List.Item
								style={{
									cursor: "pointer",
									background: f.path === selectedFile ? token.colorPrimaryBg : undefined
								}}
								onClick={() => selectedHash && void selectFile(selectedHash, f.path)}
							>
								<Flex gap={8} style={{minWidth: 0, width: "100%"}}>
									<Tag style={{margin: 0}}>{f.status}</Tag>
									<Text ellipsis title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
										{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
									</Text>
								</Flex>
							</List.Item>
						)}
					/>
					<Flex
						vertical
						gap={6}
						style={{
							flex: 1,
							minWidth: 0,
							overflow: "auto",
							padding: 8,
							border: `1px solid ${token.colorBorderSecondary}`,
							borderRadius: token.borderRadius
						}}
					>
						{selectedCommit ? (
							<>
								<Text type="secondary">标题</Text>
								<div style={{whiteSpace: "pre-wrap", overflowWrap: "anywhere"}}>{selectedCommit.subject}</div>
								<Text type="secondary">详情</Text>
								<div style={{whiteSpace: "pre-wrap", overflowWrap: "anywhere"}}>
									{selectedCommit.body ? (
										selectedCommit.body
									) : (
										<Text type="secondary">无</Text>
									)}
								</div>
							</>
						) : (
							<Text type="secondary">选择一个提交</Text>
						)}
					</Flex>
				</Flex>
				<DiffView
					text={diff}
					loading={diffLoading}
					added={files.find((file) => file.path === selectedFile)?.status === "A"}
				/>
			</Flex>
		</Flex>
	);

	const changesPane = (
		<Flex gap={12} style={{flex: 1, minHeight: 0}}>
			<Flex
				vertical
				style={{
					width: 320,
					flexShrink: 0,
					minHeight: 0,
					border: `1px solid ${token.colorBorderSecondary}`,
					borderRadius: token.borderRadius
				}}
			>
				<div style={{flex: 1, minHeight: 0, overflow: "auto"}}>
					{changeFiles.length === 0 && !changesLoading ? (
						<Empty style={{marginTop: 48}} description={repoId ? "没有未提交的修改" : "请先添加仓库"} />
					) : (
						changeFiles.map((file) => (
							<div
								key={file.path}
								onClick={() => setSelectedChangePath(file.path)}
								style={{
									display: "flex",
									alignItems: "center",
									gap: 8,
									padding: "6px 8px",
									cursor: "pointer",
									background: file.path === selectedChangePath ? token.colorPrimaryBg : undefined
								}}
							>
								<Tag style={{margin: 0}}>{file.status}</Tag>
								<Text ellipsis title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
									{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
								</Text>
							</div>
						))
					)}
				</div>
				<Flex vertical gap={6} style={{flexShrink: 0, padding: 8, borderTop: `1px solid ${token.colorBorderSecondary}`}}>
					<Text type="secondary">标题</Text>
					<Input
						value={commitTitle}
						placeholder="提交标题"
						disabled={!repoId || degraded || committing}
						onChange={(e) => setCommitTitle(e.target.value)}
					/>
					<Text type="secondary">描述</Text>
					<Input.TextArea
						value={commitBody}
						placeholder="提交描述"
						rows={3}
						disabled={!repoId || degraded || committing}
						onChange={(e) => setCommitBody(e.target.value)}
					/>
					<Button
						type="primary"
						block
						autoInsertSpace={false}
						loading={committing}
						disabled={!repoId || degraded || changeFiles.length === 0 || commitTitle.trim() === ""}
						onClick={() => void submitCommit()}
					>
						提交
					</Button>
				</Flex>
			</Flex>
			<DiffView
				text={changeDiff}
				loading={changeDiffLoading}
				added={changeFiles.find((file) => file.path === selectedChangePath)?.status === "A"}
			/>
		</Flex>
	);

	return (
		<Flex vertical gap={12} style={{flex: 1, minHeight: 0, padding: 12}}>
			<Flex align="center" gap={8} wrap>
				<Select
					style={{minWidth: 200}}
					placeholder="选择仓库"
					loading={reposLoading}
					value={repoId ?? undefined}
					onChange={(v) => setRepoId(v)}
					options={repos.map((r) => ({value: r.id, label: r.name, title: r.path}))}
					notFoundContent="尚未添加仓库"
				/>
				<Select
					style={{minWidth: 180}}
					placeholder={
						activeWorktree
							? branchLabel({
									detached: activeWorktree.detached,
									branch: activeWorktree.branch,
									shortHash: activeWorktree.shortHash
								})
							: "分支"
					}
					loading={switching}
					disabled={!repoId || degraded || switching || branches.length === 0}
					value={currentBranch ?? undefined}
					showSearch
					optionFilterProp="label"
					onChange={(name) => void switchTo(name)}
					options={branches.map((name) => ({value: name, label: name}))}
					notFoundContent="没有本地分支"
				/>
				<Button icon={<PlusOutlined />} onClick={openPicker}>
					添加仓库
				</Button>
				<Popconfirm
					title="从列表移除该仓库？"
					description="不会删除磁盘上的目录。"
					okText="移除"
					cancelText="取消"
					disabled={!repoId}
					onConfirm={() => void removeRepo()}
				>
					<Button disabled={!repoId}>从列表移除</Button>
				</Popconfirm>
				{showWorktreeSelect(worktreeCount) && (
					<Select
						style={{minWidth: 220}}
						value={worktreePath ?? undefined}
						onChange={(v) => setWorktreePath(v)}
						options={worktrees.map((w) => ({value: w.path, label: w.path}))}
					/>
				)}
				<Flex align="center" gap={4}>
					<Switch size="small" checked={allBranches} onChange={setAllBranches} disabled={!repoId} />
					<Text>所有分支</Text>
				</Flex>
				<Button
					icon={<ReloadOutlined />}
					disabled={!repoId}
					onClick={() => setReloadTick((n) => n + 1)}
				>
					刷新
				</Button>
			</Flex>
			{degraded && <Alert type="warning" showIcon message={DEGRADED_TEXT} />}
			<Tabs
				activeKey={tab}
				onChange={(k) => setTab(k as GitMainTab)}
				items={[
					{key: "changes", label: changeFiles.length > 0 ? `当前修改 (${changeFiles.length})` : "当前修改"},
					{key: "log", label: "提交记录"}
				]}
				tabBarStyle={{margin: 0}}
			/>
			{tab === "changes" && changesPane}
			{tab === "log" && logPane}

			<Modal
				title="选择 Git 仓库目录"
				open={pickerOpen}
				onCancel={() => setPickerOpen(false)}
				onOk={() => void confirmAdd()}
				okText="添加当前目录"
				confirmLoading={adding}
				okButtonProps={{disabled: !browse || browse.path === ""}}
				width={560}
				destroyOnHidden
			>
				<Flex vertical gap="small">
					<Text type="secondary">浏览的是运行服务的这台电脑上的目录</Text>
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
						<Text code style={{wordBreak: "break-all"}}>
							{browse?.path || "（选择盘符）"}
						</Text>
					</Flex>
					<Spin spinning={pickerLoading}>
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
