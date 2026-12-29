import {visiblePoll} from "../../utils/visiblePoll.ts";
import {randomId} from "../../utils/randomId.ts";
import {scheduleHttpSave, trackHttpSave} from "./workspaceSave.ts";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {
	Alert,
	Button,
	Flex,
	Input,
	InputNumber,
	Select,
	Space,
	Spin,
	Switch,
	Table,
	TreeSelect,
	Typography,
	message,
	Modal
} from "antd";
import {
	ArrowDownOutlined,
	ArrowUpOutlined,
	DeleteOutlined,
	PlusOutlined
} from "@ant-design/icons";
import httpClient, {
	HTTP_METHODS,
	type HttpAssertion,
	type HttpBodyMode,
	type HttpCollection,
	type HttpFolder,
	type HttpLoadtestReport,
	type HttpLoadtestStep,
	type HttpMethod,
	type HttpOp,
	type HttpRequestSummary,
	type LoadtestFrequency,
	type LoadtestLocalOp,
	type LoadtestPreRunEntry,
	type LoadtestSnapshot,
	type LoadtestStepKind
} from "../../http/httpClient.ts";
import {AssertionEditor, OpsEditor} from "./OpsPanel.tsx";
import {KvTable} from "./KvTable.tsx";
import {JsonBodyEditor} from "./JsonBodyEditor.tsx";
import {FormItemsEditor} from "./FormItemsEditor.tsx";
import {VarHintInput} from "./VarHintInput.tsx";
import {formItemsAfterBodyModeChange} from "./formItems.ts";
import {coerceOpsCollectionScope} from "./varScopes.ts";
import {LoadtestChart} from "./LoadtestChart.tsx";
import {LoadtestReportDrawer} from "./LoadtestReportDrawer.tsx";
import {
	fmtMs,
	fmtNum,
	fmtPct,
	downloadLoadtestReportJson,
	downloadLoadtestReports,
	reportListMetrics,
	selectedLoadtestReports
} from "./loadtestReportView.ts";
import {LOADTEST_AUTOSAVE_MS, lastSavedKeyAfterPersist, loadtestPersistKey, shouldAutosave, shouldNotifyLoadtestRename} from "./loadtestPersist.ts";
import {useKeepAliveActive} from "../../layout/keepAliveActive.ts";

const {Text, Title} = Typography;

const VU_WARNING = "本机 CPU / 句柄 / 网卡可能成为瓶颈，数字不一定代表被测服务";

const FREQ_OPTIONS: {value: LoadtestFrequency; label: string}[] = [
	{value: "once-all", label: "全场一次"},
	{value: "once-vu", label: "每用户一次"},
	{value: "every-iter", label: "每轮都跑"}
];

type ChainItem = {
	source: "collection" | "folder" | "request" | "case";
	sourceId: string;
	sourceName: string;
	opIndex: number;
	op: HttpOp;
};

type RefTreeNode = {
	title: string;
	value: string;
	selectable?: boolean;
	children?: RefTreeNode[];
};

export type LoadtestPanelProps = {
	id: string;
	name?: string;
	collections: HttpCollection[];
	trees: Record<string, {folders: HttpFolder[]; requests: HttpRequestSummary[]}>;
	environmentId: string | null;
	onDeleted: () => void;
	onRenamed: (name: string) => void;
};

function showError(res: {message?: string}, fallback: string) {
	message.error(res.message || fallback);
}

function emptyKv() {
	return [{key: "", value: "", enabled: true}];
}

function withOpIds(ops: HttpOp[]): LoadtestLocalOp[] {
	return ops.map((op) => {
		const row = op as LoadtestLocalOp;
		return row.id ? row : {...op, id: randomId()};
	});
}

function inheritKey(item: {source: string; sourceId: string; opIndex: number}) {
	return `${item.source}:${item.sourceId}:${item.opIndex}`;
}

function syncLocalOpRun(ops: LoadtestLocalOp[], run: LoadtestPreRunEntry[]): LoadtestPreRunEntry[] {
	const inherit = run.filter((e) => e.source !== "step");
	const prev = new Map(
		run.filter((e) => e.source === "step").map((e) => [`${e.sourceId}:${e.opIndex}`, e])
	);
	const local = ops.map((op, opIndex) => {
		const found = prev.get(`${op.id}:${opIndex}`) ?? run.find((e) => e.source === "step" && e.sourceId === op.id);
		return {
			key: `step:${op.id}:${opIndex}`,
			source: "step" as const,
			sourceId: op.id,
			opIndex,
			enabled: found?.enabled ?? true,
			frequency: found?.frequency ?? ("every-iter" as LoadtestFrequency)
		};
	});
	return [...inherit, ...local];
}

function emptyStep(kind: LoadtestStepKind, sortOrder: number, loadtestId: string): HttpLoadtestStep {
	return {
		id: randomId(),
		loadtestId,
		sortOrder,
		kind,
		requestId: null,
		caseId: null,
		name: kind === "ref" ? "引用" : "手填",
		method: "GET",
		url: "",
		path: [],
		query: [],
		headers: kind === "manual" ? emptyKv() : [],
		formItems: [],
		bodyMode: "none",
		bodyText: "",
		authMode: "none",
		auth: {},
		timeoutMs: 30000,
		preOps: [],
		assertions: [],
		preRun: [],
		postOps: [],
		postRun: []
	};
}

function buildRefTree(
	collections: HttpCollection[],
	trees: Record<string, {folders: HttpFolder[]; requests: HttpRequestSummary[]}>
): RefTreeNode[] {
	const walk = (collectionId: string, parentId: string | null): RefTreeNode[] => {
		const tree = trees[collectionId] ?? {folders: [], requests: []};
		const folders = tree.folders.filter((f) => f.parentId === parentId);
		const requests = tree.requests.filter((r) => r.folderId === parentId);
		return [
			...folders.map((f) => ({
				title: f.name,
				value: `folder:${f.id}`,
				selectable: false,
				children: walk(collectionId, f.id)
			})),
			...requests.map((r) => ({
				title: `${r.method} ${r.name}`,
				value: `request:${r.id}`,
				children: (r.cases ?? []).map((cse) => ({
					title: cse.name,
					value: `case:${cse.id}`
				}))
			}))
		];
	};
	return collections.map((col) => ({
		title: col.name,
		value: `collection:${col.id}`,
		selectable: false,
		children: walk(col.id, null)
	}));
}

function requestExistsInTrees(
	trees: Record<string, {requests: HttpRequestSummary[]}>,
	requestId: string
): boolean {
	return Object.values(trees).some((tree) => tree.requests.some((req) => req.id === requestId));
}

function findRequestIdForCase(
	trees: Record<string, {requests: HttpRequestSummary[]}>,
	caseId: string
): string | null {
	for (const tree of Object.values(trees)) {
		for (const req of tree.requests) {
			if ((req.cases ?? []).some((cse) => cse.id === caseId)) return req.id;
		}
	}
	return null;
}

function findTreeTitle(nodes: RefTreeNode[], value: string): string | null {
	for (const node of nodes) {
		if (node.value === value) return node.title;
		if (node.children) {
			const found = findTreeTitle(node.children, value);
			if (found) return found;
		}
	}
	return null;
}

function refSelectValue(step: HttpLoadtestStep): string | undefined {
	if (step.caseId) return `case:${step.caseId}`;
	if (step.requestId) return `request:${step.requestId}`;
	return undefined;
}

function fmtTime(unixSec: number): string {
	return new Date(unixSec * 1000).toLocaleString();
}

function LoadtestLiveBlock({
	loadtestId,
	poll,
	seed,
	setPoll,
	loadReports,
	onFlags
}: {
	loadtestId: string;
	poll: boolean;
	seed: LoadtestSnapshot | null;
	setPoll: (value: boolean) => void;
	loadReports: () => Promise<void>;
	onFlags: (flags: {liveForThis: boolean; otherRunning: boolean}) => void;
}) {
	const [snapshot, setSnapshot] = useState<LoadtestSnapshot | null>(seed);
	const keepAliveActive = useKeepAliveActive();

	useEffect(() => {
		if (seed) setSnapshot(seed);
	}, [seed]);

	useEffect(() => {
		if (!poll || !keepAliveActive) return;
		let cancelled = false;
		const pull = async () => {
			const res = await httpClient.currentLoadtestRun();
			if (cancelled) return;
			if (res.code !== 200) throw Error(res.message);
			const snap = res.result ?? null;
			setSnapshot(snap);
			if (!snap?.running) {
				setPoll(false);
				if (!snap || snap.loadtestId === loadtestId) void loadReports();
			}
		};
		const stop = visiblePoll(pull, 1000);
		return () => {
			cancelled = true;
			stop();
		};
	}, [poll, keepAliveActive, loadReports, loadtestId, setPoll]);

	const snapForThis = snapshot?.loadtestId === loadtestId ? snapshot : null;
	const liveForThis = Boolean(snapForThis?.running);
	const otherRunning = Boolean(snapshot?.running && snapshot.loadtestId && snapshot.loadtestId !== loadtestId);

	useEffect(() => {
		onFlags({liveForThis, otherRunning});
	}, [liveForThis, otherRunning, onFlags]);

	if (!snapForThis) {
		return <Text type="secondary">未运行</Text>;
	}

	return (
		<>
			<Flex gap={16} wrap="wrap" style={{marginBottom: 12}}>
				<Text>状态 {snapForThis.running ? "运行中" : "已结束"}</Text>
				<Text>耗时 {(snapForThis.elapsedMs / 1000).toFixed(1)}s</Text>
				<Text>虚拟用户 {snapForThis.activeVus}</Text>
				<Text>完成 {snapForThis.completed}</Text>
				<Text>失败 {snapForThis.failed}</Text>
				<Text>前置错误 {snapForThis.preErrorCount}</Text>
				<Text>瞬时QPS {fmtNum(snapForThis.instantQps)}</Text>
				<Text>累计QPS {fmtNum(snapForThis.cumulativeQps)}</Text>
				<Text>错误率 {fmtPct(snapForThis.errorRate)}</Text>
				<Text>p50 {fmtNum(snapForThis.p50, 1)}ms</Text>
				<Text>p95 {fmtNum(snapForThis.p95, 1)}ms</Text>
				<Text>p99 {fmtNum(snapForThis.p99, 1)}ms</Text>
			</Flex>
			<LoadtestChart series={snapForThis.series ?? []} />
		</>
	);
}

function InheritOpsEditor({
	chain,
	preRun,
	onChange,
	emptyText
}: {
	chain: ChainItem[];
	preRun: LoadtestPreRunEntry[];
	onChange: (next: LoadtestPreRunEntry[]) => void;
	emptyText: string;
}) {
	const byKey = new Map(preRun.map((e) => [e.key, e]));
	const patchEntry = (item: ChainItem, patch: Partial<LoadtestPreRunEntry>) => {
		const key = inheritKey(item);
		const prev = byKey.get(key);
		const nextEntry: LoadtestPreRunEntry = {
			key,
			source: item.source,
			sourceId: item.sourceId,
			opIndex: item.opIndex,
			enabled: prev?.enabled ?? true,
			frequency: prev?.frequency ?? "every-iter",
			...patch
		};
		onChange([...preRun.filter((e) => e.key !== key && e.source !== "step"), nextEntry, ...preRun.filter((e) => e.source === "step")]);
	};
	if (chain.length === 0) {
		return (
			<Text type="secondary" style={{display: "block", marginBottom: 8}}>
				{emptyText}
			</Text>
		);
	}
	return (
		<div style={{marginBottom: 8}}>
			{chain.map((item) => {
				const key = inheritKey(item);
				const entry = byKey.get(key);
				return (
					<Flex key={key} gap={8} align="center" style={{marginBottom: 8}}>
						<Switch
							size="small"
							checked={entry?.enabled !== false}
							onChange={(enabled) => patchEntry(item, {enabled})}
						/>
						<Select
							size="small"
							style={{width: 140}}
							value={entry?.frequency ?? "every-iter"}
							options={FREQ_OPTIONS}
							onChange={(frequency: LoadtestFrequency) => patchEntry(item, {frequency})}
						/>
						<Text>
							{item.sourceName} · {item.op.type}
						</Text>
					</Flex>
				);
			})}
		</div>
	);
}

export function LoadtestPanel({
	id,
	name: nameFromTree,
	collections,
	trees,
	environmentId,
	onDeleted,
	onRenamed
}: LoadtestPanelProps) {
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [starting, setStarting] = useState(false);
	const [name, setName] = useState("");
	const nameDirtyRef = useRef(false);
	const [vuTarget, setVuTarget] = useState(10);
	const [rampSeconds, setRampSeconds] = useState(0);
	const [durationSeconds, setDurationSeconds] = useState<number | null>(30);
	const [maxRequests, setMaxRequests] = useState<number | null>(null);
	const [steps, setSteps] = useState<HttpLoadtestStep[]>([]);
	const [chains, setChains] = useState<Record<string, ChainItem[]>>({});
	const [postChains, setPostChains] = useState<Record<string, ChainItem[]>>({});
	const [inheritChanged, setInheritChanged] = useState<Record<string, boolean>>({});
	const [postInheritChanged, setPostInheritChanged] = useState<Record<string, boolean>>({});
	const [assertionCounts, setAssertionCounts] = useState<Record<string, number>>({});
	const [expandedRowKeys, setExpandedRowKeys] = useState<string[]>([]);
	const [snapshotSeed, setSnapshotSeed] = useState<LoadtestSnapshot | null>(null);
	const [poll, setPoll] = useState(false);
	const [liveForThis, setLiveForThis] = useState(false);
	const [otherRunning, setOtherRunning] = useState(false);
	const [reports, setReports] = useState<HttpLoadtestReport[]>([]);
	const [selectedReportIds, setSelectedReportIds] = useState<string[]>([]);
	const [reportBatchBusy, setReportBatchBusy] = useState(false);
	const [detailReport, setDetailReport] = useState<HttpLoadtestReport | null>(null);
	const [reportLoading, setReportLoading] = useState(false);
	const [varNames, setVarNames] = useState<string[]>([]);
	const lastSavedRef = useRef("");
	const hydratedRef = useRef(false);

	useEffect(() => {
		void httpClient.listEnvVarMatrix().then((res) => {
			if (res.code === 200 && res.result) {
				setVarNames(res.result.keys.filter((k) => k.length > 0));
			}
		});
	}, [environmentId]);

	const onDeletedRef = useRef(onDeleted);
	onDeletedRef.current = onDeleted;
	const onRenamedRef = useRef(onRenamed);
	onRenamedRef.current = onRenamed;

	useEffect(() => {
		if (nameFromTree == null) return;
		setName(nameFromTree);
		nameDirtyRef.current = false;
	}, [nameFromTree]);
	const allRequests = useMemo(
		() => Object.values(trees).flatMap((t) => t.requests),
		[trees]
	);
	const refTree = useMemo(() => buildRefTree(collections, trees), [collections, trees]);

	const patchStep = (stepId: string, patch: Partial<HttpLoadtestStep>) => {
		setSteps((prev) => prev.map((s) => (s.id === stepId ? {...s, ...patch} : s)));
	};

	const loadReports = useCallback(async () => {
		setReportLoading(true);
		const res = await httpClient.listLoadtestReports(id);
		setReportLoading(false);
		if (res.code === 200 && res.result) {
			setReports(res.result);
			const keep = new Set(res.result.map((row) => row.id));
			setSelectedReportIds((prev) => prev.filter((key) => keep.has(key)));
		} else showError(res, "加载报告失败");
	}, [id]);

	useEffect(() => {
		setSelectedReportIds([]);
	}, [id]);

	const selectedReports = useMemo(
		() => selectedLoadtestReports(reports, selectedReportIds),
		[reports, selectedReportIds]
	);

	const handleExportSelectedReports = useCallback(async () => {
		if (selectedReports.length === 0) return;
		setReportBatchBusy(true);
		try {
			await downloadLoadtestReports(selectedReports);
		} finally {
			setReportBatchBusy(false);
		}
	}, [selectedReports]);

	const handleDeleteSelectedReports = useCallback(() => {
		if (selectedReports.length === 0) return;
		Modal.confirm({
			title: `删除勾选的 ${selectedReports.length} 份报告？`,
			okText: "删除",
			okButtonProps: {danger: true},
			cancelText: "取消",
			onOk: async () => {
				setReportBatchBusy(true);
				try {
					let ok = 0;
					let fail = 0;
					for (const row of selectedReports) {
						const res = await httpClient.deleteLoadtestReport(id, row.id);
						if (res.code === 200) ok += 1;
						else fail += 1;
					}
					if (ok) message.success(`已删除 ${ok}`);
					if (fail) message.error(`${fail} 份删除失败`);
					setSelectedReportIds([]);
					await loadReports();
				} finally {
					setReportBatchBusy(false);
				}
			}
		});
	}, [id, loadReports, selectedReports]);

	const loadChainsFor = useCallback(
		async (list: HttpLoadtestStep[]) => {
			const nextChains: Record<string, ChainItem[]> = {};
			const nextPostChains: Record<string, ChainItem[]> = {};
			const nextCounts: Record<string, number> = {};
			const nextChanged: Record<string, boolean> = {};
			const nextPostChanged: Record<string, boolean> = {};
			const nextPreRun: Record<string, LoadtestPreRunEntry[]> = {};
			const nextPostRun: Record<string, LoadtestPreRunEntry[]> = {};
			await Promise.all(
				list
					.filter((s) => s.kind === "ref" && s.requestId)
					.map(async (s) => {
						const preview = await httpClient.inheritPreview(id, {
							requestId: s.requestId!,
							caseId: s.caseId,
							stepId: s.id
						});
						if (preview.code === 200 && preview.result && Array.isArray(preview.result.chain)) {
							nextChains[s.id] = preview.result.chain as ChainItem[];
						}
						if (preview.code === 200 && preview.result && Array.isArray(preview.result.postChain)) {
							nextPostChains[s.id] = preview.result.postChain as ChainItem[];
						}
						const aligned = preview.result?.aligned;
						if (aligned) {
							nextChanged[s.id] = Boolean(aligned.inheritChanged);
							if (Array.isArray(aligned.entries)) nextPreRun[s.id] = aligned.entries;
						}
						const postAligned = preview.result?.postAligned;
						if (postAligned) {
							nextPostChanged[s.id] = Boolean(postAligned.inheritChanged);
							if (Array.isArray(postAligned.entries)) nextPostRun[s.id] = postAligned.entries;
						}
						if (s.caseId) {
							const cse = await httpClient.getCase(s.caseId);
							nextCounts[s.id] = cse.result?.assertions?.length ?? 0;
						} else if (s.requestId) {
							const req = await httpClient.getRequest(s.requestId);
							nextCounts[s.id] = req.result?.assertions?.length ?? 0;
						}
					})
			);
			setChains(nextChains);
			setPostChains(nextPostChains);
			setInheritChanged(nextChanged);
			setPostInheritChanged(nextPostChanged);
			setAssertionCounts(nextCounts);
			if (Object.keys(nextPreRun).length || Object.keys(nextPostRun).length) {
				setSteps((prev) =>
					prev.map((step) => ({
						...step,
						...(nextPreRun[step.id] ? {preRun: nextPreRun[step.id]!} : {}),
						...(nextPostRun[step.id] ? {postRun: nextPostRun[step.id]!} : {})
					}))
				);
			}
		},
		[id]
	);

	useEffect(() => {
		let cancelled = false;
		hydratedRef.current = false;
		setLoading(true);
		setPoll(false);
		setSnapshotSeed(null);
		setLiveForThis(false);
		setOtherRunning(false);
		void (async () => {
			const res = await httpClient.getLoadtest(id);
			if (cancelled) return;
			if (res.code !== 200 || !res.result) {
				showError(res, "加载压测失败");
				if (res.code === 404) onDeletedRef.current();
				setLoading(false);
				return;
			}
			const lt = res.result;
			setName(lt.name);
			nameDirtyRef.current = false;
			setVuTarget(lt.vuTarget);
			setRampSeconds(lt.rampSeconds);
			setDurationSeconds(lt.durationSeconds);
			setMaxRequests(lt.maxRequests);
			setSteps(lt.steps);
			setExpandedRowKeys(lt.steps.map((s) => s.id));
			lastSavedRef.current = loadtestPersistKey({
				name: lt.name,
				vuTarget: lt.vuTarget,
				rampSeconds: lt.rampSeconds,
				durationSeconds: lt.durationSeconds,
				maxRequests: lt.maxRequests,
				steps: lt.steps
			});
			hydratedRef.current = true;
			await loadChainsFor(lt.steps);
			if (cancelled) return;
			setLoading(false);
			await loadReports();
			const run = await httpClient.currentLoadtestRun();
			if (cancelled) return;
			if (run.code === 200 && run.result?.running) {
				setSnapshotSeed(run.result);
				setPoll(true);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [id, loadChainsFor, loadReports]);

	const onLiveFlags = useCallback((flags: {liveForThis: boolean; otherRunning: boolean}) => {
		setLiveForThis((prev) => (prev === flags.liveForThis ? prev : flags.liveForThis));
		setOtherRunning((prev) => (prev === flags.otherRunning ? prev : flags.otherRunning));
	}, []);

	const persist = useCallback(
		async (opts?: {silent?: boolean}): Promise<boolean> => {
			if (!hydratedRef.current) return false;
			if (!opts?.silent) setSaving(true);
			const res = await trackHttpSave(httpClient.patchLoadtest(id, {
				...(nameDirtyRef.current ? {name} : {}),
				vuTarget,
				rampSeconds,
				durationSeconds,
				maxRequests: maxRequests && maxRequests > 0 ? maxRequests : null,
				steps: steps.map((s, sortOrder) => ({
					id: s.id,
					kind: s.kind,
					sortOrder,
					requestId: s.requestId,
					caseId: s.caseId,
					name: s.name,
					method: s.method,
					url: s.url,
					path: s.path,
					query: s.query,
					headers: s.headers,
					formItems: s.formItems,
					bodyMode: s.bodyMode,
					bodyText: s.bodyText,
					authMode: s.authMode,
					auth: s.auth,
					timeoutMs: s.timeoutMs,
					preOps: s.preOps,
					assertions: s.assertions,
					preRun: s.preRun,
					postOps: s.postOps,
					postRun: s.postRun
				}))
			}));
			if (!opts?.silent) setSaving(false);
			if (res.code !== 200 || !res.result) {
				showError(res, "保存失败");
				return false;
			}
			const serverSnap = {
				name: res.result.name,
				vuTarget: res.result.vuTarget,
				rampSeconds: res.result.rampSeconds,
				durationSeconds: res.result.durationSeconds,
				maxRequests: res.result.maxRequests,
				steps: res.result.steps
			};
			const localSnap = {
				name: res.result.name,
				vuTarget,
				rampSeconds,
				durationSeconds,
				maxRequests,
				steps
			};
			lastSavedRef.current = lastSavedKeyAfterPersist({
				silent: Boolean(opts?.silent),
				local: localSnap,
				server: serverSnap
			});
			if (!opts?.silent) setSteps(res.result.steps);
			nameDirtyRef.current = false;
			if (shouldNotifyLoadtestRename(name, res.result.name)) {
				setName(res.result.name);
				onRenamedRef.current(res.result.name);
			}
			return true;
		},
		[id, name, vuTarget, rampSeconds, durationSeconds, maxRequests, steps]
	);

	const persistRef = useRef(persist);
	persistRef.current = persist;

	useEffect(() => {
		const nextKey = loadtestPersistKey({
			name,
			vuTarget,
			rampSeconds,
			durationSeconds,
			maxRequests,
			steps
		});
		if (!shouldAutosave({loading, lastKey: lastSavedRef.current, nextKey})) return;
		return scheduleHttpSave(() => {
			void persistRef.current({silent: true});
		}, LOADTEST_AUTOSAVE_MS);
	}, [loading, name, vuTarget, rampSeconds, durationSeconds, maxRequests, steps]);

	const handleSave = async () => {
		if (await persist()) message.success("已保存");
	};

	const handleStart = async () => {
		if (environmentId?.startsWith("hc-")) {
			message.warning("压测暂不支持共享环境，请先选择个人环境");
			return;
		}
		setStarting(true);
		try {
			const saved = await persist();
			if (!saved) return;
			const res = await httpClient.startLoadtest(id, environmentId);
			if (res.code !== 200 || !res.result) {
				showError(res, "启动失败");
				return;
			}
			setSnapshotSeed(res.result);
			if (res.result.running) setPoll(true);
			else void loadReports();
		} finally {
			setStarting(false);
		}
	};

	const handleStop = async () => {
		const res = await httpClient.stopLoadtest();
		if (res.code !== 200) {
			showError(res, "停止失败");
			return;
		}
		setPoll(true);
	};

	const handleRefChange = async (step: HttpLoadtestStep, value: string | undefined) => {
		if (!value) {
			patchStep(step.id, {
				requestId: null,
				caseId: null,
				name: "引用",
				preRun: syncLocalOpRun(step.preOps, []),
				postRun: syncLocalOpRun(step.postOps, [])
			});
			setChains((prev) => {
				const next = {...prev};
				delete next[step.id];
				return next;
			});
			setPostChains((prev) => {
				const next = {...prev};
				delete next[step.id];
				return next;
			});
			setAssertionCounts((prev) => {
				const next = {...prev};
				delete next[step.id];
				return next;
			});
			setInheritChanged((prev) => {
				const next = {...prev};
				delete next[step.id];
				return next;
			});
			setPostInheritChanged((prev) => {
				const next = {...prev};
				delete next[step.id];
				return next;
			});
			return;
		}
		const idx = value.indexOf(":");
		const kind = value.slice(0, idx);
		const rawId = value.slice(idx + 1);
		let requestId: string | null = null;
		let caseId: string | null = null;
		if (kind === "case") {
			caseId = rawId;
			requestId = findRequestIdForCase(trees, rawId);
		} else if (kind === "request") {
			requestId = rawId;
		}
		if (!requestId) {
			message.error("无法解析引用的请求");
			return;
		}
		const preview = await httpClient.inheritPreview(id, {requestId, caseId, stepId: step.id});
		const chain = Array.isArray(preview.result?.chain) ? (preview.result!.chain as ChainItem[]) : [];
		const aligned = preview.result?.aligned as {entries?: LoadtestPreRunEntry[]} | undefined;
		const postChain = Array.isArray(preview.result?.postChain) ? (preview.result!.postChain as ChainItem[]) : [];
		const postAligned = preview.result?.postAligned;
		const inheritEntries = Array.isArray(aligned?.entries)
			? aligned!.entries.filter((e) => e.source !== "step")
			: chain.map((item) => ({
					key: inheritKey(item),
					source: item.source,
					sourceId: item.sourceId,
					opIndex: item.opIndex,
					enabled: true,
					frequency: "every-iter" as LoadtestFrequency
				}));
		const title = findTreeTitle(refTree, value) ?? "引用";
		const postInheritEntries = Array.isArray(postAligned?.entries)
			? postAligned.entries.filter((e) => e.source !== "step")
			: postChain.map((item) => ({
					key: inheritKey(item),
					source: item.source,
					sourceId: item.sourceId,
					opIndex: item.opIndex,
					enabled: true,
					frequency: "every-iter" as LoadtestFrequency
				}));
		const preRun = syncLocalOpRun(step.preOps, inheritEntries);
		const postRun = syncLocalOpRun(step.postOps, postInheritEntries);
		patchStep(step.id, {requestId, caseId, name: title, preRun, postRun});
		setChains((prev) => ({...prev, [step.id]: chain}));
		setPostChains((prev) => ({...prev, [step.id]: postChain}));
		setInheritChanged((prev) => ({...prev, [step.id]: false}));
		setPostInheritChanged((prev) => ({...prev, [step.id]: false}));
		if (caseId) {
			const cse = await httpClient.getCase(caseId);
			setAssertionCounts((prev) => ({...prev, [step.id]: cse.result?.assertions?.length ?? 0}));
		} else {
			const req = await httpClient.getRequest(requestId);
			setAssertionCounts((prev) => ({...prev, [step.id]: req.result?.assertions?.length ?? 0}));
		}
	};

	const addStep = (kind: LoadtestStepKind) => {
		const next = emptyStep(kind, steps.length, id);
		setSteps((prev) => [...prev, next]);
		setExpandedRowKeys((prev) => [...prev, next.id]);
	};

	const moveStep = (index: number, dir: -1 | 1) => {
		const nextIndex = index + dir;
		if (nextIndex < 0 || nextIndex >= steps.length) return;
		const copy = [...steps];
		const [row] = copy.splice(index, 1);
		copy.splice(nextIndex, 0, row!);
		setSteps(copy.map((s, i) => ({...s, sortOrder: i})));
	};

	const removeStep = (stepId: string) => {
		setSteps((prev) => prev.filter((s) => s.id !== stepId).map((s, i) => ({...s, sortOrder: i})));
		setExpandedRowKeys((prev) => prev.filter((k) => k !== stepId));
	};

	const missingRef = steps.some(
		(step) => step.kind === "ref" && (!step.requestId || !requestExistsInTrees(trees, step.requestId))
	);
	const startBlocked = otherRunning || missingRef;
	const startBlockedReason = otherRunning ? "已有压测在运行" : missingRef ? "请求不存在" : undefined;

	const renderStepDetail = (step: HttpLoadtestStep) => {
		const localOpsChange = (phase: "pre" | "post", ops: HttpOp[]) => {
			const localOps = withOpIds(coerceOpsCollectionScope(ops, step.kind === "ref"));
			if (phase === "pre") {
				patchStep(step.id, {preOps: localOps, preRun: syncLocalOpRun(localOps, step.preRun)});
			} else {
				patchStep(step.id, {postOps: localOps, postRun: syncLocalOpRun(localOps, step.postRun)});
			}
		};
		if (step.kind === "ref") {
			const refMissing = !step.requestId || !requestExistsInTrees(trees, step.requestId);
			const hasSavedInherit = (step.preRun ?? []).some((e) => e.source !== "step");
			return (
				<div>
					<Text strong style={{display: "block", marginBottom: 8}}>
						引用请求
					</Text>
					<TreeSelect
						allowClear
						showSearch
						treeNodeFilterProp="title"
						placeholder="选择请求或用例"
						style={{width: "100%", marginBottom: 12}}
						value={refSelectValue(step)}
						treeData={refTree}
						onChange={(value) => void handleRefChange(step, value)}
					/>
					{refMissing ? (
						<Text type="danger" style={{display: "block", marginBottom: 8}}>
							请求不存在
						</Text>
					) : null}
					<div style={{marginBottom: 8}}>
						<Text strong style={{marginRight: 8}}>
							继承前置
						</Text>
						{inheritChanged[step.id] && hasSavedInherit ? (
							<Text type="warning">前置已变化</Text>
						) : null}
					</div>
					<InheritOpsEditor
						chain={chains[step.id] ?? []}
						preRun={step.preRun}
						emptyText="无继承前置"
						onChange={(preRun) => patchStep(step.id, {preRun})}
					/>
					<Text strong style={{display: "block", margin: "12px 0 8px"}}>
						本步前置
					</Text>
					<OpsEditor
						phase="pre"
						allowIfThenFail={false}
						allowCollectionScope
						ops={step.preOps}
						onChange={(ops) => localOpsChange("pre", ops)}
						requests={allRequests}
						varNames={varNames}
					/>
					<div style={{margin: "12px 0 8px"}}>
						<Text strong style={{marginRight: 8}}>
							继承后置
						</Text>
						{postInheritChanged[step.id] && (step.postRun ?? []).some((e) => e.source !== "step") ? (
							<Text type="warning">后置已变化</Text>
						) : null}
					</div>
					<InheritOpsEditor
						chain={postChains[step.id] ?? []}
						preRun={step.postRun}
						emptyText="无继承后置"
						onChange={(postRun) => patchStep(step.id, {postRun})}
					/>
					<Text strong style={{display: "block", margin: "12px 0 8px"}}>
						本步后置
					</Text>
					<OpsEditor
						phase="post"
						allowIfThenFail
						allowCollectionScope
						ops={step.postOps}
						onChange={(ops) => localOpsChange("post", ops)}
						requests={allRequests}
						varNames={varNames}
					/>
					<Text type="secondary" style={{display: "block", marginTop: 8}}>
						请求断言 {assertionCounts[step.id] ?? 0} 条
					</Text>
				</div>
			);
		}
		return (
			<div>
				<Flex gap={8} style={{marginBottom: 8}}>
					<Select
						value={(HTTP_METHODS.includes(step.method as HttpMethod) ? step.method : "GET") as HttpMethod}
						style={{width: 110}}
						onChange={(method: HttpMethod) => patchStep(step.id, {method})}
						options={HTTP_METHODS.map((m) => ({value: m, label: m}))}
					/>
					<VarHintInput
						value={step.url}
						placeholder="URL"
						varNames={varNames}
						onChange={(url) => patchStep(step.id, {url})}
						style={{flex: 1}}
					/>
					<InputNumber
						min={0}
						value={step.timeoutMs}
						addonAfter="ms"
						onChange={(v) => patchStep(step.id, {timeoutMs: v ?? 30000})}
					/>
				</Flex>
				<Text strong style={{display: "block", marginBottom: 8}}>
					Headers
				</Text>
				<KvTable
					items={step.headers.length ? step.headers : emptyKv()}
					onChange={(headers) => patchStep(step.id, {headers})}
					varNames={varNames}
				/>
				<Text strong style={{display: "block", margin: "12px 0 8px"}}>
					Body
				</Text>
				<Select
					value={step.bodyMode}
					style={{width: 160, marginBottom: 8}}
					onChange={(bodyMode: HttpBodyMode) => {
						if (bodyMode === "urlencoded" || bodyMode === "multipart") {
							patchStep(step.id, {
								bodyMode,
								formItems: formItemsAfterBodyModeChange(bodyMode, step.formItems ?? [])
							});
							return;
						}
						patchStep(step.id, {bodyMode});
					}}
					options={[
						{value: "none", label: "none"},
						{value: "json", label: "json"},
						{value: "raw", label: "raw"},
						{value: "urlencoded", label: "urlencoded"},
						{value: "multipart", label: "multipart"}
					]}
				/>
				{step.bodyMode === "urlencoded" || step.bodyMode === "multipart" ? (
					<FormItemsEditor
						items={step.formItems ?? []}
						onChange={(formItems) => patchStep(step.id, {formItems})}
						varNames={varNames}
						showKind={step.bodyMode === "multipart"}
						files={{}}
						onPickFile={() => undefined}
					/>
				) : step.bodyMode === "json" || step.bodyMode === "raw" ? (
					<JsonBodyEditor
						value={step.bodyText}
						onChange={(bodyText) => patchStep(step.id, {bodyText})}
						varNames={varNames}
					/>
				) : null}
				<Text strong style={{display: "block", margin: "12px 0 8px"}}>
					本步前置
				</Text>
				<OpsEditor
					phase="pre"
					allowIfThenFail={false}
					allowCollectionScope={false}
					ops={step.preOps}
					onChange={(ops) => localOpsChange("pre", ops)}
					requests={allRequests}
					varNames={varNames}
				/>
				<Text strong style={{display: "block", margin: "12px 0 8px"}}>
					本步后置
				</Text>
				<OpsEditor
					phase="post"
					allowIfThenFail
					allowCollectionScope={false}
					ops={step.postOps}
					onChange={(ops) => localOpsChange("post", ops)}
					requests={allRequests}
					varNames={varNames}
				/>
				<Text strong style={{display: "block", margin: "12px 0 8px"}}>
					断言
				</Text>
				<AssertionEditor
					assertions={step.assertions ?? []}
					onChange={(assertions: HttpAssertion[]) => patchStep(step.id, {assertions})}
					varNames={varNames}
				/>
			</div>
		);
	};

	if (loading) {
		return (
			<Flex align="center" justify="center" style={{padding: 48}}>
				<Spin />
			</Flex>
		);
	}

	return (
		<div>
			<Flex justify="space-between" align="center" gap={8} style={{marginBottom: 12}}>
				<Title level={5} style={{margin: 0}}>
					压测配置
				</Title>
				<Space>
					<Button onClick={() => void handleSave()} loading={saving}>
						保存
					</Button>
					{liveForThis ? (
						<Button danger onClick={() => void handleStop()}>
							停止
						</Button>
					) : (
						<Button
							type="primary"
							onClick={() => void handleStart()}
							loading={starting}
							disabled={startBlocked}
							title={startBlockedReason}
						>
							开始
						</Button>
					)}
				</Space>
			</Flex>
			<Flex gap={8} wrap="wrap" style={{marginBottom: 12}}>
				<Input
					value={name}
					placeholder="名称"
					onChange={(e) => {
						nameDirtyRef.current = true;
						setName(e.target.value);
					}}
					style={{width: 220}}
				/>
				<InputNumber
					min={1}
					value={vuTarget}
					addonBefore="虚拟用户"
					onChange={(v) => setVuTarget(v ?? 1)}
				/>
				<InputNumber
					min={0}
					value={rampSeconds}
					addonBefore="爬升"
					addonAfter="s"
					onChange={(v) => setRampSeconds(v ?? 0)}
				/>
				<InputNumber
					min={0}
					value={durationSeconds ?? undefined}
					addonBefore="时长"
					addonAfter="s"
					onChange={(v) => setDurationSeconds(v == null ? null : v)}
				/>
				<InputNumber
					min={0}
					value={maxRequests ?? undefined}
					addonBefore="总请求"
					placeholder="不限制"
					onChange={(v) => setMaxRequests(v == null || v === 0 ? null : v)}
				/>
			</Flex>
			{vuTarget >= 2000 ? (
				<Alert type="warning" showIcon message={VU_WARNING} style={{marginBottom: 12}} />
			) : null}
			{otherRunning ? (
				<Alert type="info" showIcon message="已有压测在运行" style={{marginBottom: 12}} />
			) : null}
			{missingRef ? (
				<Alert type="error" showIcon message="请求不存在" style={{marginBottom: 12}} />
			) : null}
			<Flex justify="space-between" align="center" style={{marginBottom: 8}}>
				<Text strong>步骤</Text>
				<Space>
					<Button size="small" icon={<PlusOutlined />} onClick={() => addStep("ref")}>
						引用
					</Button>
					<Button size="small" icon={<PlusOutlined />} onClick={() => addStep("manual")}>
						手填
					</Button>
				</Space>
			</Flex>
			<Table
				size="small"
				rowKey="id"
				pagination={false}
				dataSource={steps}
				expandable={{
					expandedRowKeys,
					onExpandedRowsChange: (keys) => setExpandedRowKeys(keys.map(String)),
					expandedRowRender: (step) => renderStepDetail(step)
				}}
				columns={[
					{
						title: "#",
						width: 48,
						render: (_value, _row, index) => index + 1
					},
					{
						title: "类型",
						width: 80,
						render: (_value, row) => (row.kind === "ref" ? "引用" : "手填")
					},
					{title: "名称", dataIndex: "name"},
					{
						title: "操作",
						width: 140,
						render: (_value, row, index) => (
							<Space>
								<Button
									type="text"
									size="small"
									icon={<ArrowUpOutlined />}
									disabled={index === 0}
									onClick={() => moveStep(index, -1)}
								/>
								<Button
									type="text"
									size="small"
									icon={<ArrowDownOutlined />}
									disabled={index === steps.length - 1}
									onClick={() => moveStep(index, 1)}
								/>
								<Button
									type="text"
									size="small"
									danger
									icon={<DeleteOutlined />}
									onClick={() => removeStep(row.id)}
								/>
							</Space>
						)
					}
				]}
			/>
			<Title level={5} style={{marginTop: 24}}>
				实时
			</Title>
			<LoadtestLiveBlock
				loadtestId={id}
				poll={poll}
				seed={snapshotSeed}
				setPoll={setPoll}
				loadReports={loadReports}
				onFlags={onLiveFlags}
			/>
			<Flex justify="space-between" align="center" style={{marginTop: 24, marginBottom: 8}}>
				<Title level={5} style={{margin: 0}}>
					报告
				</Title>
				<Space>
					<Button
						size="small"
						disabled={selectedReports.length === 0}
						loading={reportBatchBusy}
						onClick={() => void handleExportSelectedReports()}
					>
						导出勾选{selectedReports.length ? ` (${selectedReports.length})` : ""}
					</Button>
					<Button
						size="small"
						danger
						disabled={selectedReports.length === 0}
						loading={reportBatchBusy}
						onClick={handleDeleteSelectedReports}
					>
						删除勾选{selectedReports.length ? ` (${selectedReports.length})` : ""}
					</Button>
				</Space>
			</Flex>
			<Table
				size="small"
				rowKey="id"
				loading={reportLoading}
				dataSource={reports}
				pagination={false}
				rowSelection={{
					selectedRowKeys: selectedReportIds,
					onChange: (keys) => setSelectedReportIds(keys.map(String))
				}}
				columns={[
					{title: "时间", dataIndex: "createdAt", render: (value: number) => fmtTime(value)},
					{title: "状态", render: (_value, row) => reportListMetrics(row).statusLabel},
					{title: "VU", render: (_value, row) => {
						const vu = reportListMetrics(row).vu;
						return vu == null ? "—" : String(vu);
					}},
					{title: "时长", render: (_value, row) => {
						const sec = reportListMetrics(row).durationSeconds;
						return sec == null ? "—" : `${sec}s`;
					}},
					{title: "完成", render: (_value, row) => {
						const n = reportListMetrics(row).completed;
						return n == null ? "—" : String(n);
					}},
					{title: "QPS", render: (_value, row) => fmtNum(reportListMetrics(row).qps)},
					{title: "p95", render: (_value, row) => fmtMs(reportListMetrics(row).p95)},
					{title: "错误率", render: (_value, row) => fmtPct(reportListMetrics(row).errorRate)},
					{
						title: "操作",
						width: 200,
						render: (_value, row) => (
							<Space>
								<Button type="link" size="small" onClick={() => setDetailReport(row)}>
									详情
								</Button>
								<Button type="link" size="small" onClick={() => downloadLoadtestReportJson(row)}>
									导出
								</Button>
								<Button
									type="link"
									danger
									size="small"
									onClick={() => {
										void (async () => {
											const res = await httpClient.deleteLoadtestReport(id, row.id);
											if (res.code === 200) {
												message.success("已删除");
												void loadReports();
											} else {
												showError(res, "删除报告失败");
											}
										})();
									}}
								>
									删除
								</Button>
							</Space>
						)
					}
				]}
			/>
			<LoadtestReportDrawer
				open={detailReport != null}
				report={detailReport}
				onClose={() => setDetailReport(null)}
			/>
		</div>
	);
}
