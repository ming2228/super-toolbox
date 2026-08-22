import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import type {ReactNode} from "react";
import {Link, useNavigate, useParams} from "react-router-dom";
import {
	Breadcrumb,
	Button,
	Empty,
	Flex,
	List,
	Modal,
	Space,
	Spin,
	Table,
	Typography,
	message
} from "antd";
import {
	FileOutlined,
	FolderOutlined,
	HomeOutlined,
	PlayCircleOutlined,
	ReloadOutlined,
	RotateLeftOutlined,
	RotateRightOutlined,
	SwapOutlined,
	ZoomInOutlined,
	ZoomOutOutlined
} from "@ant-design/icons";
import localFiles, {
	type LocalFilesDirEntry,
	type MediaMeta,
	createZipJob,
	downloadUrl,
	fileUrl,
	getZipJob,
	playbackUrl,
	mediaCoverUrl,
	sharePagePath,
	zipJobFileUrl,
	type SelectedItem
} from "../http/localFiles.ts";
import PlyrPlayer from "../components/PlyrPlayer.tsx";
import FolderTreeSelectModal from "../components/lanShare/FolderTreeSelectModal.tsx";

const {Title, Text} = Typography;

function formatSize(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
	return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function joinPath(base: string, name: string): string {
	return [base, name].filter(Boolean).join("/");
}

function formatClock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const r = s % 60;
	if (h > 0) {
		return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
	}
	return `${m}:${String(r).padStart(2, "0")}`;
}

function formatProgressHint(meta?: MediaMeta): string {
	if (!meta || !(meta.position > 0)) return "";
	if (meta.duration && meta.duration > 0) {
		const pct = Math.min(100, Math.round((meta.position / meta.duration) * 100));
		return `${formatClock(meta.position)} / ${formatClock(meta.duration)} · ${pct}%`;
	}
	return formatClock(meta.position);
}

function ImagePreviewModal({
	open,
	src,
	title,
	onClose
}: {
	open: boolean;
	src?: string;
	title?: string;
	onClose: () => void;
}) {
	const [scale, setScale] = useState(1);
	const [rotate, setRotate] = useState(0);
	const [flipX, setFlipX] = useState(false);
	const [flipY, setFlipY] = useState(false);

	useEffect(() => {
		if (!open) {
			setScale(1);
			setRotate(0);
			setFlipX(false);
			setFlipY(false);
		}
	}, [open]);

	return (
		<Modal
			open={open}
			title={title || "查看"}
			footer={null}
			centered
			width="auto"
			destroyOnHidden
			onCancel={onClose}
			styles={{body: {padding: 12, maxWidth: "90vw"}}}
		>
			<Flex vertical align="center" gap="middle">
				<div
					style={{
						overflow: "auto",
						maxWidth: "90vw",
						maxHeight: "70vh",
						display: "flex",
						alignItems: "center",
						justifyContent: "center"
					}}
				>
					{src ? (
						<img
							src={src}
							alt=""
							draggable={false}
							style={{
								display: "block",
								maxWidth: "90vw",
								maxHeight: "70vh",
								transform: `scale(${flipX ? -scale : scale}, ${flipY ? -scale : scale}) rotate(${rotate}deg)`,
								transition: "transform 0.2s ease"
							}}
						/>
					) : null}
				</div>
				<Space wrap>
					<Button
						icon={<ZoomInOutlined />}
						onClick={() => setScale((s) => Math.min(5, Number((s + 0.25).toFixed(2))))}
					/>
					<Button
						icon={<ZoomOutOutlined />}
						onClick={() => setScale((s) => Math.max(0.25, Number((s - 0.25).toFixed(2))))}
					/>
					<Button icon={<RotateLeftOutlined />} onClick={() => setRotate((r) => r - 90)} />
					<Button icon={<RotateRightOutlined />} onClick={() => setRotate((r) => r + 90)} />
					<Button icon={<SwapOutlined />} onClick={() => setFlipX((v) => !v)} />
					<Button icon={<SwapOutlined rotate={90} />} onClick={() => setFlipY((v) => !v)} />
				</Space>
			</Flex>
		</Modal>
	);
}

function CoverThumb({meta}: {meta?: MediaMeta}) {
	const [failedMd5, setFailedMd5] = useState<string | null>(null);
	// 后台 ensure-covers 完成后 hasCover 变为 true，需清掉先前的加载失败状态
	useEffect(() => {
		if (meta?.hasCover) setFailedMd5(null);
	}, [meta?.hasCover, meta?.contentMd5]);

	const showCover =
		Boolean(meta?.hasCover) && meta != null && failedMd5 !== meta.contentMd5;
	if (showCover && meta) {
		return (
			<img
				className="lan-share-cover-thumb"
				src={mediaCoverUrl(meta.contentMd5)}
				alt=""
				loading="lazy"
				onError={() => setFailedMd5(meta.contentMd5)}
			/>
		);
	}
	return (
		<div className="lan-share-cover-placeholder">
			{meta?.hasCover ? <FileOutlined /> : <PlayCircleOutlined />}
		</div>
	);
}

type DirDownloadStatus = "packing" | "downloading";

function dirDownloadLabel(status?: DirDownloadStatus): string {
	if (status === "packing") return "打包中";
	if (status === "downloading") return "下载中";
	return "下载";
}

function EntryActionButtons({
	isDir,
	isVideo,
	isImage,
	path,
	dirDownloadStatus,
	onPlay,
	onView,
	onDownloadFile,
	onDownloadDir
}: {
	isDir: boolean;
	isVideo: boolean;
	isImage: boolean;
	path: string;
	dirDownloadStatus?: DirDownloadStatus;
	onPlay: (path: string) => void;
	onView: (path: string) => void;
	onDownloadFile: (path: string) => void;
	onDownloadDir: (path: string) => void;
}) {
	if (isDir) {
		const busy = Boolean(dirDownloadStatus);
		return (
			<Button
				size="small"
				loading={busy}
				disabled={busy}
				onClick={(e) => {
					e.stopPropagation();
					onDownloadDir(path);
				}}
			>
				{dirDownloadLabel(dirDownloadStatus)}
			</Button>
		);
	}
	if (isVideo) {
		return (
			<Space size="small">
				<Button
					size="small"
					type="primary"
					onClick={(e) => {
						e.stopPropagation();
						onPlay(path);
					}}
				>
					播放
				</Button>
				<Button
					size="small"
					onClick={(e) => {
						e.stopPropagation();
						onDownloadFile(path);
					}}
				>
					下载
				</Button>
			</Space>
		);
	}
	if (isImage) {
		return (
			<Space size="small">
				<Button
					size="small"
					type="primary"
					onClick={(e) => {
						e.stopPropagation();
						onView(path);
					}}
				>
					查看
				</Button>
				<Button
					size="small"
					onClick={(e) => {
						e.stopPropagation();
						onDownloadFile(path);
					}}
				>
					下载
				</Button>
			</Space>
		);
	}
	return (
		<Button
			size="small"
			onClick={(e) => {
				e.stopPropagation();
				onDownloadFile(path);
			}}
		>
			下载
		</Button>
	);
}

export default function LanShareBrowsePage() {
	const navigate = useNavigate();
	const params = useParams();
	const project = params.project ?? "";
	const splat = params["*"] ?? "";
	const relPath = useMemo(
		() =>
			splat
				.split("/")
				.map((s) => {
					try {
						return decodeURIComponent(s);
					} catch {
						return s;
					}
				})
				.filter(Boolean)
				.join("/"),
		[splat]
	);

	const [loading, setLoading] = useState(false);
	const [entries, setEntries] = useState<LocalFilesDirEntry[]>([]);
	const [error, setError] = useState("");
	const [playing, setPlaying] = useState<string | null>(null);
	const [previewImage, setPreviewImage] = useState<string | null>(null);
	/** 按项目内相对路径记录文件夹下载状态，换目录不丢 */
	const [dirDownloadByPath, setDirDownloadByPath] = useState<
		Record<string, DirDownloadStatus>
	>({});
	const [metaByPath, setMetaByPath] = useState<Record<string, MediaMeta>>({});
	const [recent, setRecent] = useState<MediaMeta[]>([]);
	const [singleFile, setSingleFile] = useState<{
		name: string;
		size: number;
		isVideo: boolean;
		isImage: boolean;
		path: string;
	} | null>(null);
	const [treeModalOpen, setTreeModalOpen] = useState(false);
	const [selectedFolderPath, setSelectedFolderPath] = useState<string>("");
	const pageAliveRef = useRef(true);
	const dirDownloadByPathRef = useRef(dirDownloadByPath);
	dirDownloadByPathRef.current = dirDownloadByPath;

	const clearDirDownload = useCallback((rel: string) => {
		setDirDownloadByPath((prev) => {
			if (!(rel in prev)) return prev;
			const next = {...prev};
			delete next[rel];
			return next;
		});
	}, []);

	const load = useCallback(async () => {
		if (!project) return;
		setLoading(true);
		setError("");
		setPlaying(null);
		setPreviewImage(null);
		setSingleFile(null);
		setMetaByPath({});
		setRecent([]);
		try {
			const res = await localFiles.listDir(project, relPath);
			if (res.code === 200 && res.result) {
				const data = res.result as {
					entries?: LocalFilesDirEntry[];
					type?: string;
					name?: string;
					size?: number;
					isVideo?: boolean;
					isImage?: boolean;
					path?: string;
				};
				if (data.type === "file") {
					setEntries([]);
					setSingleFile({
						name: data.name || "",
						size: data.size || 0,
						isVideo: Boolean(data.isVideo),
						isImage: Boolean(data.isImage),
						path: data.path || relPath
					});
				} else {
					const list = data.entries || [];
					setEntries(list);

					const filePaths = list
						.filter((e) => e.type === "file")
						.map((e) => joinPath(relPath, e.name));
					const videoPaths = list
						.filter((e) => e.type === "file" && e.isVideo)
						.map((e) => joinPath(relPath, e.name));

					let map: Record<string, MediaMeta> = {};
					if (filePaths.length) {
						const metaRes = await localFiles.batchMediaMeta(project, filePaths);
						if (metaRes.code === 200 && Array.isArray(metaRes.result)) {
							for (const m of metaRes.result) {
								if (m?.lastPath) map[m.lastPath] = m;
							}
							setMetaByPath(map);
						}
					}

					// 列表先出来；无封面视频后台分批用 ffmpeg 预热（未播放也会有封面）
					const missingCover = videoPaths.filter((p) => !map[p]?.hasCover);
					if (missingCover.length) {
						void (async () => {
							const chunkSize = 8;
							for (let i = 0; i < missingCover.length; i += chunkSize) {
								const chunk = missingCover.slice(i, i + chunkSize);
								try {
									const coverRes = await localFiles.ensureMediaCovers(project, chunk);
									if (coverRes.code !== 200 || !Array.isArray(coverRes.result)) continue;
									setMetaByPath((prev) => {
										const next = {...prev};
										for (const m of coverRes.result!) {
											if (m?.lastPath) next[m.lastPath] = m;
										}
										return next;
									});
								} catch {
									// ignore chunk errors
								}
							}
						})();
					}

					if (!relPath) {
						const recentRes = await localFiles.listRecentMedia(project, 12);
						if (recentRes.code === 200 && Array.isArray(recentRes.result)) {
							setRecent(recentRes.result);
						}
					}
				}
			} else {
				setEntries([]);
				setError(res.message || "无法访问");
			}
		} catch {
			setEntries([]);
			setError("请求失败");
		} finally {
			setLoading(false);
		}
	}, [project, relPath]);

	useEffect(() => {
		void load();
	}, [load]);

	useEffect(() => {
		pageAliveRef.current = true;
		return () => {
			pageAliveRef.current = false;
		};
	}, []);

	const crumbs = useMemo(() => {
		const parts = relPath ? relPath.split("/") : [];
		const items: {title: ReactNode; onClick?: () => void}[] = [
			{
				title: (
					<span>
						<HomeOutlined /> {project}
					</span>
				),
				onClick: () => navigate(sharePagePath(project))
			}
		];
		parts.forEach((part, i) => {
			const path = parts.slice(0, i + 1).join("/");
			items.push({
				title: part,
				onClick: () => navigate(sharePagePath(project, path))
			});
		});
		return items;
	}, [navigate, project, relPath]);

	const openEntry = (row: LocalFilesDirEntry) => {
		if (row.type === "dir") {
			navigate(sharePagePath(project, joinPath(relPath, row.name)));
		}
	};

	const startDownloadFile = (rel: string) => {
		window.location.href = downloadUrl(project, rel);
	};

	const startFolderZip = async (rel: string) => {
		setSelectedFolderPath(rel);
		setTreeModalOpen(true);
	};

	const handleTreeConfirm = async (selectedItems: SelectedItem[]) => {
		setTreeModalOpen(false);
		const rel = selectedFolderPath;
		if (dirDownloadByPathRef.current[rel]) return;
		setDirDownloadByPath((prev) => ({...prev, [rel]: "packing"}));
		try {
			const res = await createZipJob(project, rel, selectedItems);
			if (!pageAliveRef.current) return;
			if (res.code !== 200 || !res.result?.jobId) {
				message.error(res.message || "创建打包任务失败");
				return;
			}
			const jobId = res.result.jobId;
			for (;;) {
				await new Promise((r) => setTimeout(r, 800));
				if (!pageAliveRef.current) return;
				const st = await getZipJob(jobId);
				if (!pageAliveRef.current) return;
				if (st.code !== 200 || !st.result) {
					message.error(st.message || "查询打包状态失败");
					return;
				}
				if (st.result.status === "ready") {
					setDirDownloadByPath((prev) => ({...prev, [rel]: "downloading"}));
					window.location.href = zipJobFileUrl(jobId);
					await new Promise((r) => setTimeout(r, 1500));
					return;
				}
				if (st.result.status === "error") {
					message.error(st.result.error || "打包失败");
					return;
				}
			}
		} catch (e) {
			if (!pageAliveRef.current) return;
			message.error(e instanceof Error ? e.message : "打包失败");
		} finally {
			if (pageAliveRef.current) clearDirDownload(rel);
		}
	};

	const onPlay = (path: string) => {
		setPreviewImage(null);
		setPlaying(path);
	};

	const onView = (path: string) => {
		setPlaying(null);
		setPreviewImage(path);
	};

	if (!project) {
		return (
			<div className="page-container" style={{padding: 40}}>
				<Empty description="缺少项目路由，请访问 /share/{路由}" />
			</div>
		);
	}

	return (
		<div className="page-container">
			<Flex vertical gap="middle" style={{maxWidth: 1100, margin: "0 auto", padding: "24px 16px"}}>
				<Flex align="center" justify="space-between" wrap gap="middle">
					<Title level={3} style={{margin: 0}}>
						{project}
					</Title>
					<Button icon={<ReloadOutlined />} onClick={() => void load()}>
						刷新
					</Button>
				</Flex>

				<Breadcrumb
					items={crumbs.map((c, i) => ({
						title:
							i < crumbs.length - 1 ? (
								<a onClick={c.onClick}>{c.title}</a>
							) : (
								<span>{c.title}</span>
							)
					}))}
				/>

				{error ? (
					<Empty
						description={
							<Flex vertical gap={8} align="center">
								<Text type="danger">{error}</Text>
								<Text type="secondary">
									请确认已在配置页创建项目，且路由、目录正确。
								</Text>
								<Link to="/lan-share">
									<Button type="link">去配置</Button>
								</Link>
							</Flex>
						}
					/>
				) : (
					<Spin spinning={loading}>
						{singleFile ? (
							<Flex vertical gap="small" align="flex-start">
								<Text>
									{singleFile.name}（{formatSize(singleFile.size)}）
								</Text>
								<EntryActionButtons
									isDir={false}
									isVideo={singleFile.isVideo}
									isImage={singleFile.isImage}
									path={singleFile.path}
									onPlay={onPlay}
									onView={onView}
									onDownloadFile={startDownloadFile}
									onDownloadDir={startFolderZip}
								/>
							</Flex>
						) : null}

						{!singleFile && !relPath && recent.length > 0 ? (
							<Flex vertical gap="small" style={{marginBottom: 8}}>
								<Title level={5} style={{margin: 0}}>
									最近播放
								</Title>
								<List
									size="small"
									bordered
									dataSource={recent}
									renderItem={(item) => {
										const hint = formatProgressHint(item);
										const label = item.lastPath.split("/").filter(Boolean).pop() || item.lastPath;
										return (
											<List.Item
												className="lan-share-recent-item"
												onClick={() => navigate(sharePagePath(project, item.lastPath))}
											>
												<Flex align="center" gap={12} style={{width: "100%"}}>
													<CoverThumb meta={item} />
													<Flex vertical gap={0} style={{minWidth: 0, flex: 1}}>
														<Text ellipsis={{tooltip: item.lastPath}}>{label}</Text>
														{hint ? (
															<Text type="secondary" style={{fontSize: 12}}>
																{hint}
															</Text>
														) : (
															<Text type="secondary" style={{fontSize: 12}} ellipsis>
																{item.lastPath}
															</Text>
														)}
													</Flex>
												</Flex>
											</List.Item>
										);
									}}
								/>
							</Flex>
						) : null}

						{!singleFile ? (
							<Table
								rowKey="name"
								size="middle"
								pagination={false}
								dataSource={entries}
								locale={{emptyText: loading ? "加载中…" : "空目录"}}
								onRow={(row) =>
									row.type === "dir"
										? {
												onClick: () => openEntry(row),
												style: {cursor: "pointer"}
											}
										: {}
								}
								columns={[
									{
										title: "名称",
										dataIndex: "name",
										render: (name: string, row) => {
											const path = joinPath(relPath, name);
											const meta = row.type === "file" ? metaByPath[path] : undefined;
											const progress = formatProgressHint(meta);
											return (
												<Flex align="center" gap={12}>
													{row.type === "file" && row.isVideo ? (
														<CoverThumb meta={meta} />
													) : row.type === "dir" ? (
														<div className="lan-share-cover-placeholder lan-share-cover-dir">
															<FolderOutlined style={{color: "#faad14"}} />
														</div>
													) : (
														<div className="lan-share-cover-placeholder">
															<FileOutlined />
														</div>
													)}
													<Flex vertical gap={0} style={{minWidth: 0}}>
														<Text>{row.displayName || name}</Text>
														{row.displayName && row.displayName !== name ? (
															<Text type="secondary" style={{fontSize: 12}}>
																{name}
															</Text>
														) : null}
														{progress ? (
															<Text type="secondary" style={{fontSize: 12}}>
																{progress}
															</Text>
														) : null}
													</Flex>
												</Flex>
											);
										}
									},
									{
										title: "大小",
										dataIndex: "size",
										width: 120,
										render: (size: number, row) =>
											row.type === "file" ? formatSize(size) : "—"
									},
									{
										title: "修改时间",
										dataIndex: "mtime",
										width: 200,
										render: (mtime: string) => new Date(mtime).toLocaleString()
									},
									{
										title: "操作",
										key: "actions",
										width: 160,
										render: (_: unknown, row) => {
											const path = joinPath(relPath, row.name);
											return (
												<EntryActionButtons
													isDir={row.type === "dir"}
													isVideo={row.isVideo}
													isImage={row.isImage}
													path={path}
													dirDownloadStatus={dirDownloadByPath[path]}
													onPlay={onPlay}
													onView={onView}
													onDownloadFile={startDownloadFile}
													onDownloadDir={startFolderZip}
												/>
											);
										}
									}
								]}
							/>
						) : null}
					</Spin>
				)}
			</Flex>

			<Modal
				open={Boolean(playing)}
				title={playing || "播放"}
				footer={null}
				width={960}
				destroyOnHidden
				onCancel={() => setPlaying(null)}
			>
				{playing ? (
					<PlyrPlayer
						key={playing}
						src={playbackUrl(project, playing)}
						autoPlay
						projectId={project}
						relPath={playing}
					/>
				) : null}
			</Modal>

			<ImagePreviewModal
				open={Boolean(previewImage)}
				src={previewImage ? fileUrl(project, previewImage) : undefined}
				title={previewImage || "查看"}
				onClose={() => setPreviewImage(null)}
			/>

			<FolderTreeSelectModal
				open={treeModalOpen}
				project={project}
				path={selectedFolderPath}
				onCancel={() => setTreeModalOpen(false)}
				onConfirm={handleTreeConfirm}
			/>
		</div>
	);
}
