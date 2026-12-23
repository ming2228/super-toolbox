import {useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent} from "react";
import {Alert, Button, Flex, Input, Spin, Typography, message} from "antd";
import {DeleteOutlined, FolderOpenOutlined, InboxOutlined, UploadOutlined} from "@ant-design/icons";
import {useVirtualizer} from "@tanstack/react-virtual";
import {
	inboxHeartbeat,
	inboxLogin,
	inboxStatus,
	inboxUploadChunk,
	inboxUploadComplete,
	inboxUploadInit,
	inboxUploadZip,
	type InboxStatus
} from "../http/localFiles.ts";
import {
	clearLanReceiveToken,
	readLanReceiveToken,
	writeLanReceiveToken
} from "../utils/lanReceiveToken.ts";
import {readLanUploadTicket} from "../utils/lanReceiveUrl.ts";
import {INBOX_CHUNK_SIZE, chunkCountForSize, planInboxUploads} from "../utils/inboxUploadPlan.ts";
import {
	fillInboxWorkSlots,
	workUnitKey,
	type InboxWorkUnit
} from "../utils/inboxUploadScheduler.ts";
import {
	INBOX_QUEUE_STATUS_LABEL,
	failUnfinishedRoundItems,
	inboxUploadButtonDisabled,
	inboxUploadButtonLabel,
	markInboxQueueStatus,
	resetFailedForRetry,
	unfinishedRoundCount,
	uploadableQueueItems,
	type InboxQueueStatus,
	type InboxUploadPhase
} from "../utils/inboxUploadQueue.ts";
import {buildInboxZipBlob} from "../utils/inboxUploadZip.ts";
import TruncatedTextPopover from "../components/TruncatedTextPopover.tsx";

const {Title, Text} = Typography;

const HEARTBEAT_MS = 30_000;

type UploadPhase = InboxUploadPhase;

type QueueItem = {
	id: number;
	file: File;
	relativePath: string;
	status: InboxQueueStatus;
	fileId?: string;
	doneChunks?: number[];
};

function tokenStillValid(): boolean {
	const stored = readLanReceiveToken();
	return Boolean(stored && stored.expiresAt > Date.now());
}

function needsPasswordGate(status: InboxStatus): boolean {
	if (!status.hasPassword) return false;
	return !tokenStillValid();
}

function readEntryFile(entry: FileSystemFileEntry): Promise<File> {
	return new Promise((resolve, reject) => {
		entry.file(resolve, reject);
	});
}

function readDirBatch(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
	return new Promise((resolve, reject) => {
		reader.readEntries(resolve, reject);
	});
}

async function collectFromEntry(
	entry: FileSystemEntry,
	prefix: string
): Promise<Array<{file: File; relativePath: string}>> {
	if (entry.isFile) {
		const file = await readEntryFile(entry as FileSystemFileEntry);
		const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
		return [{file, relativePath}];
	}
	if (entry.isDirectory) {
		const reader = (entry as FileSystemDirectoryEntry).createReader();
		const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
		const out: Array<{file: File; relativePath: string}> = [];
		for (;;) {
			const batch = await readDirBatch(reader);
			if (batch.length === 0) break;
			for (const child of batch) {
				out.push(...(await collectFromEntry(child, nextPrefix)));
			}
		}
		return out;
	}
	return [];
}

function filesFromList(list: FileList | null): Array<{file: File; relativePath: string}> {
	if (!list) return [];
	return Array.from(list).map((file) => ({
		file,
		relativePath: file.webkitRelativePath || file.name
	}));
}

function isCanceledMessage(text: string | undefined): boolean {
	const m = (text || "").toLowerCase();
	return m === "canceled" || m === "cancelled" || m.includes("aborted");
}

function isCanceledError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const e = err as {code?: string; name?: string; message?: string};
	if (e.code === "ERR_CANCELED" || e.name === "CanceledError" || e.name === "AbortError") return true;
	return isCanceledMessage(e.message);
}

export default function LanReceivePage() {
	const [status, setStatus] = useState<InboxStatus | null>(null);
	const [loading, setLoading] = useState(true);
	const [password, setPassword] = useState("");
	const [loginLoading, setLoginLoading] = useState(false);
	const [queue, setQueue] = useState<QueueItem[]>([]);
	const [phase, setPhase] = useState<UploadPhase>("idle");
	const [uploadIndex, setUploadIndex] = useState(0);
	const [uploadTotal, setUploadTotal] = useState(0);
	const [uploadPercent, setUploadPercent] = useState(0);
	const [dragOver, setDragOver] = useState(false);
	const nextIdRef = useRef(1);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const dirInputRef = useRef<HTMLInputElement>(null);
	const parentRef = useRef<HTMLDivElement>(null);
	const queueRef = useRef<QueueItem[]>([]);
	const abortRef = useRef<AbortController | null>(null);
	const phaseRef = useRef<UploadPhase>("idle");
	const [ticket, setTicket] = useState(() => readLanUploadTicket(window.location.hash));
	const autoLoginTriedRef = useRef(false);

	const replaceQueue = (next: QueueItem[]) => {
		queueRef.current = next;
		setQueue(next);
	};

	const applyStatus = useCallback((next: InboxStatus) => {
		if (!next.enabled) {
			clearLanReceiveToken();
		}
		setStatus(next);
	}, []);

	const markDisabled = useCallback(() => {
		clearLanReceiveToken();
		setStatus((prev) =>
			prev
				? {...prev, enabled: false}
				: {
						enabled: false,
						hasStorage: false,
						hasPassword: false,
						storagePath: "",
						isLocal: false
					}
		);
	}, []);

	const loadStatus = useCallback(async () => {
		setLoading(true);
		try {
			const res = await inboxStatus();
			if (res.code === 200 && res.result) {
				applyStatus(res.result);
			} else if (res.code === 403) {
				applyStatus({
					enabled: false,
					hasStorage: false,
					hasPassword: false,
					storagePath: "",
					isLocal: false
				});
			} else {
				message.error(res.message || "加载失败");
			}
		} catch {
			message.error("加载失败");
		} finally {
			setLoading(false);
		}
	}, [applyStatus]);

	useEffect(() => {
		void loadStatus();
	}, [loadStatus]);

	useEffect(() => {
		if (ticket) {
			window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
		}
	}, [ticket]);

	const showPassword = Boolean(status?.enabled && status.hasPassword && needsPasswordGate(status));
	const showUpload = Boolean(status?.enabled && !showPassword);
	const canHeartbeat = Boolean(status?.enabled && status.hasPassword && !showPassword && !ticket);

	useEffect(() => {
		if (!canHeartbeat) return;
		if (!readLanReceiveToken()) return;
		let cancelled = false;

		const tick = async () => {
			if (document.visibilityState !== "visible") return;
			const stored = readLanReceiveToken();
			if (!stored) return;
			const res = await inboxHeartbeat(stored.token);
			if (cancelled) return;
			if (res.code === 401) {
				clearLanReceiveToken();
				setStatus((prev) => (prev ? {...prev} : prev));
				return;
			}
			if (res.code === 403) {
				markDisabled();
				return;
			}
			if (res.code === 200 && res.result) {
				const current = readLanReceiveToken();
				if (!current) return;
				writeLanReceiveToken({
					token: res.result.token ?? current.token,
					expiresAt: res.result.expiresAt
				});
			}
		};

		const onVisibility = () => {
			if (document.visibilityState === "visible") void tick();
		};

		void tick();
		const id = setInterval(() => void tick(), HEARTBEAT_MS);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			cancelled = true;
			clearInterval(id);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [canHeartbeat, markDisabled]);

	const addItems = (items: Array<{file: File; relativePath: string}>) => {
		if (items.length === 0) return;
		replaceQueue([
			...queueRef.current,
			...items.map((item) => ({
				id: nextIdRef.current++,
				file: item.file,
				relativePath: item.relativePath,
				status: "pending" as const
			}))
		]);
	};

	const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
		addItems(filesFromList(e.target.files));
		e.target.value = "";
	};

	const handleDrop = async (e: DragEvent) => {
		e.preventDefault();
		setDragOver(false);
		const items = Array.from(e.dataTransfer.items || []);
		const collected: Array<{file: File; relativePath: string}> = [];
		if (items.length > 0) {
			for (const item of items) {
				if (item.kind !== "file") continue;
				const entry = item.webkitGetAsEntry?.() ?? null;
				if (entry) {
					collected.push(...(await collectFromEntry(entry, "")));
				} else {
					const file = item.getAsFile();
					if (file) {
						collected.push({file, relativePath: file.webkitRelativePath || file.name});
					}
				}
			}
		} else {
			collected.push(...filesFromList(e.dataTransfer.files));
		}
		addItems(collected);
	};

	const handleLogin = async (qrTicket?: string) => {
		setLoginLoading(true);
		try {
			const res = await inboxLogin(qrTicket ? {ticket: qrTicket} : {password});
			if (res.code === 200 && res.result) {
				writeLanReceiveToken({token: res.result.token, expiresAt: res.result.expiresAt});
				setPassword("");
				setStatus((prev) => (prev ? {...prev} : prev));
				return;
			}
			if (res.code === 403) {
				markDisabled();
				return;
			}
			message.error(res.message || "登录失败");
		} catch {
			message.error(qrTicket ? "扫码授权失败，请重新扫码或输入接收密钥" : "登录失败，请重试");
		} finally {
			if (qrTicket) setTicket("");
			setLoginLoading(false);
		}
	};

	useEffect(() => {
		if (!status?.enabled || !status.hasPassword || !ticket || autoLoginTriedRef.current) return;
		autoLoginTriedRef.current = true;
		void handleLogin(ticket);
	}, [status, ticket]);

	const rowVirtualizer = useVirtualizer({
		count: queue.length,
		getScrollElement: () => parentRef.current,
		estimateSize: () => 40,
		overscan: 8
	});

	const busy = phase === "uploading" || phase === "stopping";

	const stopUpload = () => {
		if (phaseRef.current !== "uploading") return;
		abortRef.current?.abort();
		phaseRef.current = "stopping";
		setPhase("stopping");
	};

	const runUpload = async () => {
		if (phaseRef.current !== "idle" && phaseRef.current !== "paused") return;
		if (uploadableQueueItems(queueRef.current).length === 0) return;

		const authToken = () => readLanReceiveToken()?.token;

		const ac = new AbortController();
		abortRef.current = ac;
		phaseRef.current = "uploading";
		setPhase("uploading");

		const clearDeadChunkSession = (id: number) => {
			replaceQueue(
				queueRef.current.map((row) =>
					row.id === id
						? {id: row.id, file: row.file, relativePath: row.relativePath, status: row.status}
						: row
				)
			);
		};

		const tryCompletePending = async (): Promise<"ok" | "401" | "403" | "abort"> => {
			for (const item of [...queueRef.current]) {
				if (ac.signal.aborted) return "abort";
				if (item.status === "uploaded" || !item.fileId) continue;
				const done = new Set(item.doneChunks ?? []);
				if (done.size < chunkCountForSize(item.file.size)) continue;
				const res = await inboxUploadComplete(item.fileId, authToken());
				if (res.code === 200) {
					replaceQueue(markInboxQueueStatus(queueRef.current, [item.id], "uploaded"));
					continue;
				}
				if (ac.signal.aborted || isCanceledMessage(res.message)) return "abort";
				if (res.code === 401) {
					clearLanReceiveToken();
					setStatus((prev) => (prev ? {...prev} : prev));
					message.error(res.message || "需要重新输入密码");
					return "401";
				}
				if (res.code === 403) {
					markDisabled();
					return "403";
				}
				if (res.code === 400) {
					clearDeadChunkSession(item.id);
				}
				message.error(res.message || `上传失败：${item.relativePath}`);
			}
			return "ok";
		};

		const pendingOutcome = await tryCompletePending();
		if (pendingOutcome === "401" || pendingOutcome === "403") {
			abortRef.current = null;
			phaseRef.current = "idle";
			setPhase("idle");
			setUploadPercent(0);
			setUploadIndex(0);
			setUploadTotal(0);
			return;
		}
		if (pendingOutcome === "abort") {
			abortRef.current = null;
			phaseRef.current = "paused";
			setPhase("paused");
			return;
		}

		replaceQueue(resetFailedForRetry(queueRef.current));
		const snapshot = uploadableQueueItems(queueRef.current);
		if (snapshot.length === 0) {
			abortRef.current = null;
			message.success("上传完成");
			phaseRef.current = "idle";
			setPhase("idle");
			setUploadPercent(0);
			setUploadIndex(0);
			setUploadTotal(0);
			return;
		}

		const plan = planInboxUploads(
			snapshot.map((q) => ({id: q.id, relativePath: q.relativePath, size: q.file.size}))
		);
		const roundIds = new Set(snapshot.map((q) => q.id));
		const doneChunks = new Map<number, Set<number>>();
		for (const item of snapshot) {
			if (item.doneChunks && item.doneChunks.length > 0) {
				doneChunks.set(item.id, new Set(item.doneChunks));
			}
		}

		setUploadTotal(roundIds.size);
		setUploadIndex(roundIds.size - snapshot.filter((q) => roundIds.has(q.id)).length);
		setUploadPercent(0);

		const inFlight = new Set<string>();
		const doneZips = new Set<string>();
		const failedZips = new Set<string>();
		const skipKeys = new Set<string>();
		const fileIds = new Map<number, string>();
		for (const item of snapshot) {
			if (item.fileId) fileIds.set(item.id, item.fileId);
		}
		const initWaiters = new Map<number, Promise<string | undefined>>();

		const roundState: {outcome: "ok" | "401" | "403"} = {outcome: "ok"};

		const stopped = (res?: {message?: string}) => {
			if (ac.signal.aborted || roundState.outcome === "401" || roundState.outcome === "403") return true;
			return isCanceledMessage(res?.message);
		};

		const noteAuth = (code: number, text?: string) => {
			if (roundState.outcome === "401" || roundState.outcome === "403") return;
			if (code === 401) {
				roundState.outcome = "401";
				ac.abort();
				clearLanReceiveToken();
				setStatus((prev) => (prev ? {...prev} : prev));
				message.error(text || "需要重新输入密码");
				return;
			}
			if (code === 403) {
				roundState.outcome = "403";
				ac.abort();
				markDisabled();
			}
		};

		const bumpProgress = (percent?: number) => {
			const remaining = unfinishedRoundCount(queueRef.current, roundIds);
			setUploadIndex(roundIds.size - remaining);
			if (percent !== undefined) setUploadPercent(percent);
		};

		const patchItem = (id: number, patch: Partial<QueueItem>) => {
			replaceQueue(
				queueRef.current.map((row) => {
					if (row.id !== id) return row;
					const next = {...row, ...patch};
					if (!next.fileId) {
						return {
							id: next.id,
							file: next.file,
							relativePath: next.relativePath,
							status: next.status
						};
					}
					return next;
				})
			);
		};

		const executeUnit = async (unit: InboxWorkUnit) => {
			if (stopped()) return;
			if (unit.kind === "zip") {
				const batch = plan.zips.find((z) => z.id === unit.batchId);
				if (!batch) return;
				const entries: Array<{file: File; relativePath: string}> = [];
				for (const id of batch.itemIds) {
					const item = queueRef.current.find((q) => q.id === id);
					if (!item) {
						failedZips.add(batch.id);
						replaceQueue(markInboxQueueStatus(queueRef.current, batch.itemIds, "failed"));
						return;
					}
					entries.push({file: item.file, relativePath: item.relativePath});
				}
				try {
					const blob = await buildInboxZipBlob(entries);
					if (stopped()) return;
					const res = await inboxUploadZip(blob, authToken(), ac.signal, (e) => {
						if (!e.total) return;
						setUploadPercent(Math.round((e.loaded / e.total) * 100));
					});
					if (stopped(res)) return;
					if (res.code === 401 || res.code === 403) {
						noteAuth(res.code, res.message);
						return;
					}
					if (res.code !== 200) {
						failedZips.add(batch.id);
						replaceQueue(markInboxQueueStatus(queueRef.current, batch.itemIds, "failed"));
						message.error(res.message || "上传失败");
						return;
					}
					doneZips.add(batch.id);
					replaceQueue(markInboxQueueStatus(queueRef.current, batch.itemIds, "uploaded"));
					bumpProgress(100);
				} catch (err) {
					if (stopped() || isCanceledError(err)) return;
					failedZips.add(batch.id);
					replaceQueue(markInboxQueueStatus(queueRef.current, batch.itemIds, "failed"));
					message.error(err instanceof Error ? err.message : "打包失败");
				}
				return;
			}

			const item = queueRef.current.find((q) => q.id === unit.itemId);
			if (!item) {
				skipKeys.add(workUnitKey(unit));
				return;
			}
			const large = plan.larges.find((entry) => entry.itemId === unit.itemId);
			if (!large) return;

			let waiter = initWaiters.get(item.id);
			if (!waiter) {
				waiter = (async () => {
					const existing = fileIds.get(item.id);
					if (existing) return existing;
					const res = await inboxUploadInit(
						{
							relativePath: item.relativePath,
							size: item.file.size,
							chunkSize: INBOX_CHUNK_SIZE
						},
						authToken()
					);
					if (res.code === 200 && res.result) {
						fileIds.set(item.id, res.result.fileId);
						patchItem(item.id, {fileId: res.result.fileId});
						return res.result.fileId;
					}
					if (stopped(res)) return undefined;
					if (res.code === 401 || res.code === 403) {
						noteAuth(res.code, res.message);
						return undefined;
					}
					replaceQueue(markInboxQueueStatus(queueRef.current, [item.id], "failed"));
					message.error(res.message || `上传失败：${item.relativePath}`);
					return undefined;
				})();
				initWaiters.set(item.id, waiter);
			}
			const fileId = await waiter;
			if (!fileId || stopped()) {
				if (!fileId && !stopped()) skipKeys.add(workUnitKey(unit));
				return;
			}

			const start = unit.index * INBOX_CHUNK_SIZE;
			const end = Math.min(start + INBOX_CHUNK_SIZE, item.file.size);
			const res = await inboxUploadChunk(
				fileId,
				unit.index,
				item.file.slice(start, end),
				authToken(),
				ac.signal
			);
			if (stopped(res)) return;
			if (res.code === 401 || res.code === 403) {
				noteAuth(res.code, res.message);
				return;
			}
			if (res.code === 400) {
				clearDeadChunkSession(item.id);
			}
			if (res.code !== 200) {
				skipKeys.add(workUnitKey(unit));
				replaceQueue(markInboxQueueStatus(queueRef.current, [item.id], "failed"));
				message.error(res.message || `上传失败：${item.relativePath}`);
				return;
			}

			let chunks = doneChunks.get(item.id);
			if (!chunks) {
				chunks = new Set();
				doneChunks.set(item.id, chunks);
			}
			chunks.add(unit.index);
			patchItem(item.id, {doneChunks: [...chunks]});
			bumpProgress(Math.round((chunks.size / large.chunkCount) * 100));

			if (chunks.size < large.chunkCount) return;

			const completeRes = await inboxUploadComplete(fileId, authToken());
			if (completeRes.code === 200) {
				replaceQueue(markInboxQueueStatus(queueRef.current, [item.id], "uploaded"));
				bumpProgress(100);
				return;
			}
			if (stopped(completeRes)) return;
			if (completeRes.code === 401 || completeRes.code === 403) {
				noteAuth(completeRes.code, completeRes.message);
				return;
			}
			if (completeRes.code === 400) {
				clearDeadChunkSession(item.id);
			}
			skipKeys.add(workUnitKey(unit));
			replaceQueue(markInboxQueueStatus(queueRef.current, [item.id], "failed"));
			message.error(completeRes.message || `上传失败：${item.relativePath}`);
		};

		let active = 0;
		const pump = async (): Promise<void> => {
			const units = fillInboxWorkSlots({
				plan,
				doneZips: new Set([...doneZips, ...failedZips]),
				doneChunks,
				inFlight: new Set([...inFlight, ...skipKeys])
			});
			const toStart = ac.signal.aborted || roundState.outcome === "401" || roundState.outcome === "403" ? [] : units;
			if (toStart.length === 0 && active === 0) return;
			const promises = toStart.map((unit) => {
				const key = workUnitKey(unit);
				inFlight.add(key);
				active++;
				return executeUnit(unit)
					.catch((err) => {
						if (stopped() || isCanceledError(err)) return;
						skipKeys.add(key);
						if (unit.kind === "zip") {
							failedZips.add(unit.batchId);
							const batch = plan.zips.find((z) => z.id === unit.batchId);
							if (batch) {
								replaceQueue(markInboxQueueStatus(queueRef.current, batch.itemIds, "failed"));
							}
						} else {
							replaceQueue(markInboxQueueStatus(queueRef.current, [unit.itemId], "failed"));
						}
						message.error(err instanceof Error ? err.message : "上传失败");
					})
					.finally(() => {
						inFlight.delete(key);
						active--;
					})
					.then(() => pump());
			});
			if (promises.length > 0) {
				await Promise.all(promises);
			}
		};

		try {
			await pump();
		} catch (err) {
			if (!stopped() && !isCanceledError(err)) {
				message.error(err instanceof Error ? err.message : "上传失败");
			}
		}
		abortRef.current = null;
		bumpProgress();
		setUploadPercent(0);

		if (roundState.outcome === "401" || roundState.outcome === "403") {
			phaseRef.current = "idle";
			setPhase("idle");
			return;
		}
		if (ac.signal.aborted) {
			phaseRef.current = "paused";
			setPhase("paused");
			return;
		}
		if (unfinishedRoundCount(queueRef.current, roundIds) === 0) {
			message.success("上传完成");
			phaseRef.current = "idle";
			setPhase("idle");
			return;
		}
		replaceQueue(failUnfinishedRoundItems(queueRef.current, roundIds));
		phaseRef.current = "idle";
		setPhase("idle");
	};

	const renderUploadActions = () => {
		const label = inboxUploadButtonLabel(phase, queue);
		const disabled = inboxUploadButtonDisabled(phase, queue);
		if (phase === "uploading") {
			return (
				<Flex gap="small">
					<Button type="primary" disabled>
						{label}
					</Button>
					<Button onClick={stopUpload}>停止上传</Button>
				</Flex>
			);
		}
		if (phase === "stopping") {
			return (
				<Flex gap="small">
					<Button type="primary" disabled>
						{label}
					</Button>
					<Button disabled loading>
						停止上传
					</Button>
				</Flex>
			);
		}
		return (
			<Button type="primary" disabled={disabled} onClick={() => void runUpload()}>
				{label}
			</Button>
		);
	};

	const progressText =
		busy && uploadTotal > 0 ? (
			<Text type="secondary">
				正在上传 {uploadIndex}/{uploadTotal}
				{uploadPercent > 0 ? ` ${uploadPercent}%` : ""}
			</Text>
		) : null;

	return (
		<div className="lan-receive-page">
			<Flex vertical gap="middle" className="lan-receive-shell">
				<Title level={3} style={{margin: 0, flexShrink: 0}}>
					上传文件
				</Title>
				{(loading && !status) || (status?.enabled && status.hasPassword && ticket) ? (
					<Flex justify="center" style={{padding: 48}}>
						<Spin />
					</Flex>
				) : !status?.enabled ? (
					<Alert type="warning" showIcon message="当前未开启接收" />
				) : showPassword ? (
					<Flex vertical gap="middle">
						<Text type="secondary">请输入接收密码</Text>
						<Input.Password
							value={password}
							placeholder="密码"
							onChange={(e) => setPassword(e.target.value)}
							onPressEnter={() => void handleLogin()}
						/>
						<Button type="primary" loading={loginLoading} onClick={() => void handleLogin()}>
							确认
						</Button>
					</Flex>
				) : showUpload ? (
					<>
						<div className="lan-receive-header" style={{flexShrink: 0}}>
							<div
								className={`lan-receive-drop${dragOver ? " lan-receive-drop-active" : ""}`}
								onDragOver={(e) => {
									e.preventDefault();
									setDragOver(true);
								}}
								onDragLeave={() => setDragOver(false)}
								onDrop={(e) => void handleDrop(e)}
							>
								<InboxOutlined style={{fontSize: 36, marginBottom: 8}} />
								<Text>拖拽文件或文件夹到此处</Text>
								<Flex gap="small" wrap justify="center" style={{marginTop: 16}}>
									<Button icon={<UploadOutlined />} onClick={() => fileInputRef.current?.click()}>
										选择文件
									</Button>
									<Button
										className="lan-receive-folder-picker"
										icon={<FolderOpenOutlined />}
										onClick={() => dirInputRef.current?.click()}
									>
										选择文件夹
									</Button>
								</Flex>
								<input
									ref={fileInputRef}
									type="file"
									multiple
									style={{display: "none"}}
									onChange={handleFileChange}
								/>
								<input
									ref={(el) => {
										dirInputRef.current = el;
										if (el) el.setAttribute("webkitdirectory", "");
									}}
									type="file"
									multiple
									style={{display: "none"}}
									onChange={handleFileChange}
								/>
							</div>
						</div>

						{queue.length > 0 ? (
							<div ref={parentRef} className="lan-receive-list">
								<div
									style={{
										height: `${rowVirtualizer.getTotalSize()}px`,
										width: "100%",
										position: "relative"
									}}
								>
									{rowVirtualizer.getVirtualItems().map((virtualRow) => {
										const item = queue[virtualRow.index];
										if (!item) return null;
										return (
											<div
												key={item.id}
												className="lan-receive-row"
												style={{
													position: "absolute",
													top: 0,
													left: 0,
													width: "100%",
													height: `${virtualRow.size}px`,
													transform: `translateY(${virtualRow.start}px)`
												}}
											>
												<TruncatedTextPopover
													placement="top"
													text={item.relativePath}
													className="lan-receive-row-name"
												/>
												<Text
													type={
														item.status === "failed"
															? "danger"
															: item.status === "uploaded"
																? "success"
																: "secondary"
													}
													className="lan-receive-row-status"
												>
													{INBOX_QUEUE_STATUS_LABEL[item.status]}
												</Text>
												<Button
													type="text"
													danger
													icon={<DeleteOutlined />}
													disabled={busy}
													onClick={() =>
														replaceQueue(queueRef.current.filter((row) => row.id !== item.id))
													}
												/>
											</div>
										);
									})}
								</div>
							</div>
						) : null}

						<div className="lan-receive-footer" style={{flexShrink: 0}}>
							<Flex vertical gap="small">
								{progressText}
								{renderUploadActions()}
							</Flex>
						</div>
					</>
				) : null}
			</Flex>
		</div>
	);
}
