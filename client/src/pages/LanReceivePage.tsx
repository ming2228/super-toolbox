import {useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent} from "react";
import {Alert, Button, Flex, Input, List, Spin, Typography, message} from "antd";
import {DeleteOutlined, FolderOpenOutlined, InboxOutlined, UploadOutlined} from "@ant-design/icons";
import {inboxHeartbeat, inboxLogin, inboxStatus, inboxUpload, type InboxStatus} from "../http/localFiles.ts";
import {
	clearLanReceiveToken,
	readLanReceiveToken,
	writeLanReceiveToken
} from "../utils/lanReceiveToken.ts";

const {Title, Text} = Typography;

const HEARTBEAT_MS = 30_000;

type QueueItem = {
	id: number;
	file: File;
	relativePath: string;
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

export default function LanReceivePage() {
	const [status, setStatus] = useState<InboxStatus | null>(null);
	const [loading, setLoading] = useState(true);
	const [password, setPassword] = useState("");
	const [loginLoading, setLoginLoading] = useState(false);
	const [queue, setQueue] = useState<QueueItem[]>([]);
	const [uploading, setUploading] = useState(false);
	const [uploadIndex, setUploadIndex] = useState(0);
	const [uploadTotal, setUploadTotal] = useState(0);
	const [uploadPercent, setUploadPercent] = useState(0);
	const [dragOver, setDragOver] = useState(false);
	const nextIdRef = useRef(1);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const dirInputRef = useRef<HTMLInputElement>(null);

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

	const showPassword = Boolean(status?.enabled && status.hasPassword && needsPasswordGate(status));
	const showUpload = Boolean(status?.enabled && !showPassword);
	const canHeartbeat = Boolean(status?.enabled && status.hasPassword && !showPassword);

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
		setQueue((prev) => [
			...prev,
			...items.map((item) => ({
				id: nextIdRef.current++,
				file: item.file,
				relativePath: item.relativePath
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

	const handleLogin = async () => {
		setLoginLoading(true);
		try {
			const res = await inboxLogin({password});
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
		} finally {
			setLoginLoading(false);
		}
	};

	const handleUpload = async () => {
		if (queue.length === 0 || uploading) return;
		const items = queue;
		setUploading(true);
		setUploadTotal(items.length);
		setUploadIndex(1);
		setUploadPercent(0);
		const remaining: QueueItem[] = [];
		try {
			for (let i = 0; i < items.length; i++) {
				const item = items[i];
				setUploadIndex(i + 1);
				setUploadPercent(0);
				const token = readLanReceiveToken()?.token;
				const res = await inboxUpload(item.file, item.relativePath, token, (e) => {
					if (!e.total) return;
					setUploadPercent(Math.round((e.loaded / e.total) * 100));
				});
				if (res.code === 401) {
					clearLanReceiveToken();
					remaining.push(item);
					remaining.push(...items.slice(i + 1));
					setStatus((prev) => (prev ? {...prev} : prev));
					message.error(res.message || "需要重新输入密码");
					break;
				}
				if (res.code === 403) {
					markDisabled();
					remaining.push(item);
					remaining.push(...items.slice(i + 1));
					break;
				}
				if (res.code !== 200) {
					message.error(res.message || `上传失败：${item.relativePath}`);
					remaining.push(item);
				} else {
					setUploadPercent(100);
				}
			}
			setQueue(remaining);
			if (remaining.length === 0) {
				message.success("上传完成");
			}
		} finally {
			setUploading(false);
			setUploadPercent(0);
			setUploadIndex(0);
			setUploadTotal(0);
		}
	};

	return (
		<div className="lan-receive-page">
			<Flex vertical gap="middle" style={{maxWidth: 720, width: "100%", margin: "0 auto"}}>
				<Title level={3} style={{margin: 0}}>
					接收文件
				</Title>

				{loading && !status ? (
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

						{queue.length > 0 ? (
							<List
								size="small"
								bordered
								dataSource={queue}
								renderItem={(item) => (
									<List.Item
										actions={[
											<Button
												key="del"
												type="text"
												danger
												icon={<DeleteOutlined />}
												disabled={uploading}
												onClick={() => setQueue((prev) => prev.filter((row) => row.id !== item.id))}
											/>
										]}
									>
										<Text ellipsis={{tooltip: item.relativePath}}>{item.relativePath}</Text>
									</List.Item>
								)}
							/>
						) : null}

						{uploading && uploadTotal > 0 ? (
							<Text type="secondary">
								正在上传 {uploadIndex}/{uploadTotal}
								{uploadPercent > 0 ? ` ${uploadPercent}%` : ""}
							</Text>
						) : null}

						<Button
							type="primary"
							disabled={queue.length === 0}
							loading={uploading}
							onClick={() => void handleUpload()}
						>
							开始上传
						</Button>
					</>
				) : null}
			</Flex>
		</div>
	);
}
