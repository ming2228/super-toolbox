import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import type {ReactNode} from "react";
import {Link, useParams} from "react-router-dom";
import {
	Breadcrumb,
	Button,
	Empty,
	Flex,
	Modal,
	Space,
	Spin,
	Typography,
	message
} from "antd";
import {
	FileOutlined,
	FileImageOutlined,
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
	mediaCoverUrl,
	sharePagePath,
	zipJobFileUrl,
	type SelectedItem
} from "../http/localFiles.ts";
import ShareVideoModal from "../components/lanShare/ShareVideoModal.tsx";
import FolderTreeSelectModal from "../components/lanShare/FolderTreeSelectModal.tsx";
import "./LanShareBrowsePage.css";
import {browserHistory, playbackLinkValidity} from "../utils/browserHistory.ts";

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

function ShareFileCard({name, subtitle, preview, hint, to, onOpen, details, actions}: {
	name: string;
	subtitle?: string;
	preview: ReactNode;
	hint?: string;
	to?: string;
	onOpen?: () => void;
	details?: ReactNode;
	actions?: ReactNode;
}) {
	const content = (
		<>
			<div className="lan-share-card-preview">{preview}</div>
			<div className="lan-share-card-info">
				<span className="lan-share-card-name" title={name}>{name}</span>
				{subtitle ? <span className="lan-share-card-subtitle" title={subtitle}>{subtitle}</span> : null}
				{hint ? <span className="lan-share-card-progress">{hint}</span> : null}
			</div>
		</>
	);
	return (
		<article className="lan-share-file-card" aria-label={name}>
			{to ? (
				<Link className="lan-share-card-main" to={to}>{content}</Link>
			) : (
				<button className="lan-share-card-main" type="button" onClick={onOpen}>{content}</button>
			)}
			{details || actions ? (
				<div className="lan-share-card-footer">
					<div className="lan-share-card-details">{details}</div>
					<div className="lan-share-card-actions">{actions}</div>
				</div>
			) : null}
		</article>
	);
}

function EntryPreview({isDir, isVideo, isImage, meta}: {
	isDir?: boolean;
	isVideo?: boolean;
	isImage?: boolean;
	meta?: MediaMeta;
}) {
	if (isVideo) return <CoverThumb meta={meta} />;
	return (
		<div className={`lan-share-cover-placeholder${isDir ? " lan-share-cover-dir" : ""}`}>
			{isDir ? <FolderOutlined /> : isImage ? <FileImageOutlined /> : <FileOutlined />}
		</div>
	);
}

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
	const loadVersionRef = useRef(0);
	const dirDownloadByPathRef = useRef(dirDownloadByPath);
	dirDownloadByPathRef.current = dirDownloadByPath;
	const syncLocalProgress = useCallback(() => {
		setRecent(previous => browserHistory.listPlayback(project).slice(0, 12).map(item => {
			const cover = previous.find(old => old.contentMd5 === item.contentMd5 && old.hasCover);
			return cover ? {...item, hasCover: true, coverUrl: cover.coverUrl} : item;
		}));
		setMetaByPath(previous => Object.fromEntries(Object.entries(previous).map(([path, meta]) => [path, browserHistory.withPlayback(project, meta)])));
	}, [project]);
	useEffect(() => {
		window.addEventListener("playback-history-change", syncLocalProgress);
		window.addEventListener("storage", syncLocalProgress);
		return () => {
			window.removeEventListener("playback-history-change", syncLocalProgress);
			window.removeEventListener("storage", syncLocalProgress);
		};
	}, [syncLocalProgress]);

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
		const version = ++loadVersionRef.current;
		const active = () => pageAliveRef.current && version === loadVersionRef.current;
		setLoading(true);
		setError("");
		setPlaying(null);
		setPreviewImage(null);
		setSingleFile(null);
		setMetaByPath({});
		setRecent([]);
		try {
			await browserHistory.prunePlayback(project, async item => playbackLinkValidity(await localFiles.listDir(project, item.lastPath)));
			if (!active()) return;
			setRecent(browserHistory.listPlayback(project).slice(0, 12));
			const res = await localFiles.listDir(project, relPath);
			if (!active()) return;
			if (res.code === 200 && res.result) {
				if (!relPath) {
					const ownRecent = browserHistory.listPlayback(project).slice(0, 12);
					if (ownRecent.length) {
						const covers = await localFiles.batchMediaMeta(project, ownRecent.map(item => item.lastPath));
						if (!active()) return;
						if (covers.code === 200 && Array.isArray(covers.result)) {
							const metadata = covers.result;
							setRecent(browserHistory.listPlayback(project).slice(0, 12).map(item => {
								const meta = metadata.find(row => row.contentMd5 === item.contentMd5);
								return meta ? {...item, hasCover: meta.hasCover, coverUrl: meta.coverUrl, duration: item.duration ?? meta.duration} : item;
							}));
						}
					}
				}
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
						if (!active()) return;
						if (metaRes.code === 200 && Array.isArray(metaRes.result)) {
							for (const m of metaRes.result) {
								if (m?.lastPath) map[m.lastPath] = browserHistory.withPlayback(project, m);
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
								if (!active()) return;
								const chunk = missingCover.slice(i, i + chunkSize);
								try {
									const coverRes = await localFiles.ensureMediaCovers(project, chunk);
									if (!active()) return;
									if (coverRes.code !== 200 || !Array.isArray(coverRes.result)) continue;
									setMetaByPath((prev) => {
										const next = {...prev};
										for (const m of coverRes.result!) {
											if (m?.lastPath) next[m.lastPath] = browserHistory.withPlayback(project, m);
										}
										return next;
									});
								} catch {
									// ignore chunk errors
								}
							}
						})();
					}

				}
			} else {
				setEntries([]);
				setError(res.message || "无法访问");
			}
		} catch {
			if (!active()) return;
			setEntries([]);
			setError("请求失败");
		} finally {
			if (active()) setLoading(false);
		}
	}, [project, relPath]);

	useEffect(() => {
		void load();
		return () => { loadVersionRef.current++; };
	}, [load]);

	useEffect(() => {
		window.scrollTo(0, 0);
	}, [project, relPath]);

	useEffect(() => {
		pageAliveRef.current = true;
		return () => {
			pageAliveRef.current = false;
		};
	}, []);

	const crumbs = useMemo(() => {
		const parts = relPath ? relPath.split("/") : [];
		const items: {title: ReactNode; href: string}[] = [
			{
				title: (
					<span>
						<HomeOutlined /> {project}
					</span>
				),
				href: sharePagePath(project)
			}
		];
		parts.forEach((part, i) => {
			const path = parts.slice(0, i + 1).join("/");
			items.push({
				title: part,
				href: sharePagePath(project, path)
			});
		});
		return items;
	}, [project, relPath]);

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
		<div className="page-container lan-share-browse">
			<Flex vertical gap="middle">
				<Flex className="lan-share-browse-header" align="center" justify="space-between" gap="middle">
					<Title level={3} style={{margin: 0}}>
						{project}
					</Title>
					<Button icon={<ReloadOutlined />} onClick={() => void load()}>
						刷新
					</Button>
				</Flex>

				<Breadcrumb
					className="lan-share-breadcrumb"
					items={crumbs.map((c, i) => ({
						title:
							i < crumbs.length - 1 ? (
								<Link to={c.href}>{c.title}</Link>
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
							<div className="lan-share-single-file">
								<ShareFileCard
									name={singleFile.name}
									preview={<EntryPreview isVideo={singleFile.isVideo} isImage={singleFile.isImage} />}
									onOpen={() => singleFile.isVideo ? onPlay(singleFile.path) : singleFile.isImage ? onView(singleFile.path) : startDownloadFile(singleFile.path)}
									details={formatSize(singleFile.size)}
									actions={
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
									}
								/>
							</div>
						) : (
							<>
								{!relPath && recent.length > 0 ? (
									<section className="lan-share-recent-section" aria-labelledby="lan-share-recent-title">
										<div className="lan-share-section-header">
											<Title level={5} id="lan-share-recent-title">最近播放</Title>
											<Text type="secondary" className="lan-share-recent-hint">左右滑动查看</Text>
										</div>
										<div className="lan-share-card-grid lan-share-recent-grid">
											{recent.map((item) => (
												<ShareFileCard
													key={item.contentMd5}
													name={item.lastPath.split("/").filter(Boolean).pop() || item.lastPath}
													subtitle={item.lastPath.split("/").slice(0, -1).join("/")}
													preview={<CoverThumb meta={item} />}
													hint={formatProgressHint(item)}
													to={sharePagePath(project, item.lastPath)}
													actions={<Link className="lan-share-continue" to={sharePagePath(project, item.lastPath)}><PlayCircleOutlined />继续播放</Link>}
												/>
											))}
										</div>
									</section>
								) : null}
								<section aria-labelledby="lan-share-files-title">
									<div className="lan-share-section-header">
										<Title level={5} id="lan-share-files-title">文件夹与文件</Title>
										<Text type="secondary">{entries.length} 项</Text>
									</div>
									{entries.length ? (
										<div className="lan-share-card-grid">
											{entries.map((row) => {
												const path = joinPath(relPath, row.name);
												const isDir = row.type === "dir";
												const meta = isDir ? undefined : metaByPath[path];
												const kind = isDir ? "文件夹" : row.isVideo ? "视频" : row.isImage ? "图片" : "文件";
												return (
													<ShareFileCard
														key={row.name}
														name={row.displayName || row.name}
														subtitle={row.displayName && row.displayName !== row.name ? row.name : undefined}
														preview={<EntryPreview isDir={isDir} isVideo={row.isVideo} isImage={row.isImage} meta={meta} />}
														hint={formatProgressHint(meta)}
														to={isDir || (!row.isVideo && !row.isImage) ? sharePagePath(project, path) : undefined}
														onOpen={() => row.isVideo ? onPlay(path) : onView(path)}
														details={
															<>
																<span>{kind}{isDir ? "" : " · " + formatSize(row.size)}</span>
																<time dateTime={row.mtime}>{new Date(row.mtime).toLocaleString()}</time>
															</>
														}
														actions={
															<EntryActionButtons
																isDir={isDir}
																isVideo={row.isVideo}
																isImage={row.isImage}
																path={path}
																dirDownloadStatus={dirDownloadByPath[path]}
																onPlay={onPlay}
																onView={onView}
																onDownloadFile={startDownloadFile}
																onDownloadDir={startFolderZip}
															/>
														}
													/>
												);
											})}
										</div>
									) : <Empty description={loading ? "加载中…" : "空目录"} />}
								</section>
							</>
						)}
					</Spin>
				)}
			</Flex>

			{playing ? <ShareVideoModal project={project} path={playing} onChange={setPlaying} onClose={() => setPlaying(null)} /> : null}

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
