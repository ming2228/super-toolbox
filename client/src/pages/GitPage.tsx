import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {
	Alert,
	Button,
	Empty,
	Flex,
	List,
	Modal,
	Popconfirm,
	Select,
	Spin,
	Switch,
	Tabs,
	Tag,
	Typography,
	message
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
	showWorktreeSelect,
	type GitMainTab
} from "../components/git/gitLogModel.ts";

const {Text} = Typography;

const DEGRADED_TEXT = "当前没有本机 Git，只能查看历史。Stash、三方合并和 SSH 需要安装本机 Git。";
const LANE_COLORS = ["#1677ff", "#52c41a", "#fa8c16", "#eb2f96", "#722ed1", "#13c2c2", "#faad14", "#f5222d"];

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
	const [tab, setTab] = useState<GitMainTab>("log");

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

	const [pickerOpen, setPickerOpen] = useState(false);
	const [pickerLoading, setPickerLoading] = useState(false);
	const [browse, setBrowse] = useState<HostFsBrowseResult | null>(null);
	const [adding, setAdding] = useState(false);

	// Monotonic tokens: a slower, older response must never overwrite a newer one.
	const overviewSeq = useRef(0);
	const logSeq = useRef(0);
	const filesSeq = useRef(0);
	const diffSeq = useRef(0);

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

	const logPane = (
		<Flex gap={12} style={{flex: 1, minHeight: 0}}>
			<Flex vertical style={{flex: 1, minWidth: 0, border: "1px solid #f0f0f0", borderRadius: 6}}>
				<div style={{flex: 1, minHeight: 0, overflow: "auto"}}>
					{commits.length === 0 && !logLoading ? (
						<Empty style={{marginTop: 48}} description={repoId ? "没有提交记录" : "请先添加仓库"} />
					) : (
						commits.map((c) => (
							<div
								key={c.hash}
								onClick={() => void selectCommit(c.hash)}
								style={{
									display: "flex",
									alignItems: "center",
									gap: 8,
									padding: "4px 8px",
									cursor: "pointer",
									background: c.hash === selectedHash ? "#e6f4ff" : undefined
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
			<Flex vertical gap={12} style={{flex: 1, minWidth: 0}}>
				<List
					loading={filesLoading}
					size="small"
					bordered
					style={{height: 200, overflow: "auto"}}
						locale={{emptyText: selectedHash ? "没有文件变更" : "选择一个提交"}}
						dataSource={files}
						renderItem={(f) => (
							<List.Item
								style={{
									cursor: "pointer",
									background: f.path === selectedFile ? "#e6f4ff" : undefined
								}}
								onClick={() => selectedHash && void selectFile(selectedHash, f.path)}
							>
								<Flex gap={8} style={{minWidth: 0}}>
									<Tag style={{margin: 0}}>{f.status}</Tag>
									<Text ellipsis title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
										{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
									</Text>
								</Flex>
							</List.Item>
						)}
					/>
				<pre
					style={{
						flex: 1,
						minHeight: 200,
						margin: 0,
						padding: 8,
						overflow: "auto",
						border: "1px solid #f0f0f0",
						borderRadius: 6,
						fontSize: 12,
						whiteSpace: "pre"
					}}
				>
					{diffLoading ? "加载中…" : diff}
				</pre>
			</Flex>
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
				{activeWorktree && (
					<Text strong>
						{branchLabel({
							detached: activeWorktree.detached,
							branch: activeWorktree.branch,
							shortHash: activeWorktree.shortHash
						})}
					</Text>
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
				items={[{key: "log", label: "提交记录"}]}
				tabBarStyle={{margin: 0}}
			/>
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
