import {useEffect, useRef, useState, type ReactNode} from "react";
import {createPortal} from "react-dom";
import {
	Alert,
	App,
	Button,
	Card,
	Flex,
	Modal,
	Spin,
	Typography,
	Upload
} from "antd";
import type {UploadProps} from "antd";
import {
	ArrowsAltOutlined,
	ExpandOutlined,
	FileTextOutlined,
	FullscreenExitOutlined,
	FullscreenOutlined,
	InboxOutlined,
	MinusOutlined,
	PlusOutlined
} from "@ant-design/icons";
import {Document, Page, pdfjs} from "react-pdf";
import {browserParsing, queue} from "../parsing/dispatch.ts";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {documentViewer} from "../http";
import {md5File} from "../utils/md5File";
import {browserHistory} from "../utils/browserHistory.ts";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";

const doc = queue(() => new Worker(new URL("../parsing/doc.worker.ts", import.meta.url), {type: "module"}), 5_000);
const docx = queue(() => new Worker(new URL("../parsing/docx.worker.ts", import.meta.url), {type: "module"}), 15_000);
type WordResult = {html: string; warnings?: string[]} | {error: string};

const PROGRESS_SAVE_DEBOUNCE_MS = 600;

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;

const {Text} = Typography;
const {Dragger} = Upload;

type DocType = "pdf" | "docx" | "doc";

const ZOOM_STEP = 0.1;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
/** 与 .document-viewer-preview-body 左右内边距一致；上下无内边距以拉满阅读高度 */
const FIT_PAD_X = 8;
const FIT_PAD_Y = 0;

async function requestBrowserFullscreen(el: HTMLElement) {
	const req =
		el.requestFullscreen?.bind(el) ??
		(el as HTMLElement & {webkitRequestFullscreen?: () => Promise<void>})
			.webkitRequestFullscreen?.bind(el);
	if (!req) throw new Error("当前浏览器不支持全屏");
	await req();
}

async function exitBrowserFullscreen() {
	if (!document.fullscreenElement) return;
	const exit =
		document.exitFullscreen?.bind(document) ??
		(document as Document & {webkitExitFullscreen?: () => Promise<void>})
			.webkitExitFullscreen?.bind(document);
	if (exit) await exit();
}

function detectType(name: string): DocType | null {
	const lower = name.toLowerCase();
	if (lower.endsWith(".pdf")) return "pdf";
	if (lower.endsWith(".docx")) return "docx";
	if (lower.endsWith(".doc")) return "doc";
	return null;
}

/** 用 callback ref，确保节点从空状态切到预览后仍能测到尺寸 */
function useElementSize() {
	const [el, setEl] = useState<HTMLElement | null>(null);
	const [size, setSize] = useState({width: 0, height: 0});

	useEffect(() => {
		if (!el) {
			setSize({width: 0, height: 0});
			return;
		}

		const update = () => {
			setSize({width: el.clientWidth, height: el.clientHeight});
		};
		update();

		const ro = new ResizeObserver(update);
		ro.observe(el);
		return () => ro.disconnect();
	}, [el]);

	return [setEl, size] as const;
}

type PreviewPaneProps = {
	loading: boolean;
	loadingTip?: string;
	docType: DocType | null;
	pdfUrl: string | null;
	htmlContent: string | null;
	pageNumber: number;
	/** 相对「适应容器」的缩放，1 = 长边贴满 */
	zoom: number;
	/** HTML 文档滚动比例 0~1，用于恢复进度 */
	scrollRatio: number;
	/** 变化时触发一次滚动恢复（通常为文件 MD5） */
	restoreKey: string | null;
	onPdfLoadSuccess: (numPages: number) => void;
	onPdfLoadError: (message: string) => void;
	onScrollRatioChange?: (ratio: number) => void;
};

function PreviewPane({
	loading,
	loadingTip = "解析中…",
	docType,
	pdfUrl,
	htmlContent,
	pageNumber,
	zoom,
	scrollRatio,
	restoreKey,
	onPdfLoadSuccess,
	onPdfLoadError,
	onScrollRatioChange
}: PreviewPaneProps) {
	const [viewportRef, viewportSize] = useElementSize();
	const [htmlViewport, setHtmlViewport] = useState<HTMLDivElement | null>(null);
	const scrollRestoredKeyRef = useRef<string | null>(null);
	const [pageSize, setPageSize] = useState<{width: number; height: number} | null>(null);
	/** 已完整渲染的页；换页时先保留旧页，避免白闪 */
	const [renderedPageNumber, setRenderedPageNumber] = useState<number | null>(null);
	/** 换页中冻结的绘制缩放，避免旧页被新 scale 重绘导致跳动 */
	const [paintScale, setPaintScale] = useState(1);
	/** 固定叠层舞台尺寸（CSS 像素） */
	const [stagePx, setStagePx] = useState<{width: number; height: number} | null>(null);

	useEffect(() => {
		setPageSize(null);
		setRenderedPageNumber(null);
		setPaintScale(1);
		setStagePx(null);
	}, [pdfUrl]);

	useEffect(() => {
		if (!htmlViewport || !htmlContent || !restoreKey) return;
		// 全屏切换导致 viewport 重挂载时，若滚动被清零则按进度再恢复一次
		if (scrollRestoredKeyRef.current === restoreKey && htmlViewport.scrollTop > 0) return;
		const id = window.requestAnimationFrame(() => {
			const max = htmlViewport.scrollHeight - htmlViewport.clientHeight;
			if (max > 0 && scrollRatio > 0) {
				htmlViewport.scrollTop = max * scrollRatio;
			}
			scrollRestoredKeyRef.current = restoreKey;
		});
		return () => window.cancelAnimationFrame(id);
	}, [htmlViewport, htmlContent, restoreKey, scrollRatio]);

	const availW = Math.max(0, viewportSize.width - FIT_PAD_X * 2);
	const availH = Math.max(0, viewportSize.height - FIT_PAD_Y * 2);
	const fitted = !!(pageSize && availW > 0 && availH > 0);
	const fitScale = fitted
		? Math.min(availW / pageSize.width, availH / pageSize.height)
		: 1;
	const targetScale = fitScale * zoom;
	const showPrevPage =
		renderedPageNumber != null && renderedPageNumber !== pageNumber;

	// 非换页时同步舞台与缩放；换页中冻结，防止布局跳到右下角
	useEffect(() => {
		if (!fitted || showPrevPage) return;
		const next = {
			width: pageSize.width * targetScale,
			height: pageSize.height * targetScale
		};
		setPaintScale(targetScale);
		setStagePx((prev) => {
			if (
				prev &&
				Math.abs(prev.width - next.width) < 0.5 &&
				Math.abs(prev.height - next.height) < 0.5
			) {
				return prev;
			}
			return next;
		});
	}, [fitted, showPrevPage, pageSize, targetScale]);

	if (loading) {
		return (
			<Flex justify="center" align="center" className="document-viewer-preview-empty">
				<Spin size="large" tip={loadingTip} />
			</Flex>
		);
	}

	if (docType === "pdf" && pdfUrl) {
		const renderScale = showPrevPage ? paintScale : fitted ? targetScale : paintScale;

		return (
			<div ref={viewportRef} className="document-viewer-preview-viewport">
				<div
					className="document-viewer-preview-body"
					style={{opacity: stagePx ? 1 : 0}}
				>
					<Document
						file={pdfUrl}
						loading={<Spin />}
						onLoadSuccess={({numPages: n}) => onPdfLoadSuccess(n)}
						onLoadError={(err) => onPdfLoadError(err.message || "PDF 加载失败")}
					>
						<div
							className="document-viewer-pdf-stage"
							style={
								stagePx
									? {width: stagePx.width, height: stagePx.height}
									: fitted
										? {
												width: pageSize.width * renderScale,
												height: pageSize.height * renderScale
											}
										: undefined
							}
						>
							{showPrevPage && (
								<Page
									key={renderedPageNumber}
									className="document-viewer-pdf-page-prev"
									pageNumber={renderedPageNumber}
									scale={renderScale}
									loading={null}
									renderTextLayer
									renderAnnotationLayer
								/>
							)}
							<Page
								key={pageNumber}
								className={
									showPrevPage ? "document-viewer-pdf-page-loading" : undefined
								}
								pageNumber={pageNumber}
								scale={renderScale}
								loading={null}
								renderTextLayer
								renderAnnotationLayer
								onLoadSuccess={(page) => {
									const next = {
										width: page.originalWidth,
										height: page.originalHeight
									};
									setPageSize((prev) =>
										prev &&
										prev.width === next.width &&
										prev.height === next.height
											? prev
											: next
									);
								}}
								onRenderSuccess={() => setRenderedPageNumber(pageNumber)}
							/>
						</div>
					</Document>
				</div>
				{!stagePx && (
					<Flex justify="center" align="center" className="document-viewer-preview-fitting">
						<Spin tip="适配尺寸…" />
					</Flex>
				)}
			</div>
		);
	}

	if ((docType === "docx" || docType === "doc") && htmlContent != null) {
		return (
			<div
				ref={(node) => {
					viewportRef(node);
					setHtmlViewport(node);
				}}
				className="document-viewer-preview-viewport"
				onScroll={(e) => {
					const el = e.currentTarget;
					const max = el.scrollHeight - el.clientHeight;
					onScrollRatioChange?.(max > 0 ? el.scrollTop / max : 0);
				}}
			>
				<div
					className="document-html-preview"
					style={{zoom}}
					dangerouslySetInnerHTML={{__html: htmlContent}}
				/>
			</div>
		);
	}

	return (
		<Flex vertical justify="center" align="center" gap="small" className="document-viewer-preview-empty">
			<FileTextOutlined style={{fontSize: 40, color: "#595959"}} />
			<Text type="secondary">从左侧选择 PDF / DOCX / DOC 文件开始预览</Text>
		</Flex>
	);
}

type ToolbarProps = {
	docType: DocType | null;
	fileName: string;
	loading: boolean;
	numPages: number;
	pageNumber: number;
	zoom: number;
	fullscreen: boolean;
	immersive: boolean;
	canFullscreen: boolean;
	onPageChange: (page: number) => void;
	onZoomChange: (zoom: number) => void;
	onClear: () => void;
	onToggleFullscreen: () => void;
	onToggleImmersive: () => void;
	extra?: ReactNode;
};

function PreviewToolbar({
	docType,
	fileName,
	loading,
	numPages,
	pageNumber,
	zoom,
	fullscreen,
	immersive,
	canFullscreen,
	onPageChange,
	onZoomChange,
	onClear,
	onToggleFullscreen,
	onToggleImmersive,
	extra
}: ToolbarProps) {
	const showZoom = !!docType && (docType === "pdf" ? numPages > 0 : true);
	const overlay = fullscreen || immersive;
	const vertical = overlay;

	return (
		<Flex
			vertical={vertical}
			justify={vertical ? "flex-start" : "space-between"}
			align={vertical ? "stretch" : "center"}
			gap="middle"
			wrap={vertical ? false : "wrap"}
			className={`document-viewer-toolbar${vertical ? " document-viewer-toolbar-vertical" : ""}`}
		>
			<Flex
				vertical={vertical}
				align={vertical ? "stretch" : "center"}
				gap="small"
				className="document-viewer-toolbar-title"
			>
				<Flex align="center" gap="small">
					<FileTextOutlined />
					{docType && (
						<Text type="secondary" style={{fontSize: 12}}>
							{docType.toUpperCase()}
						</Text>
					)}
				</Flex>
				<Text strong ellipsis={{tooltip: true}} style={vertical ? undefined : {maxWidth: 280}}>
					{fileName || "预览"}
				</Text>
			</Flex>
			<Flex
				vertical={vertical}
				wrap={vertical ? false : "wrap"}
				gap="small"
				align={vertical ? "stretch" : "center"}
			>
				{docType === "pdf" && numPages > 0 && (
					<>
						<Button
							size="small"
							block={vertical}
							disabled={pageNumber <= 1}
							onClick={() => onPageChange(Math.max(1, pageNumber - 1))}
						>
							上一页
						</Button>
						<Text style={{textAlign: "center"}}>
							{pageNumber} / {numPages}
						</Text>
						<Button
							size="small"
							block={vertical}
							disabled={pageNumber >= numPages}
							onClick={() => onPageChange(Math.min(numPages, pageNumber + 1))}
						>
							下一页
						</Button>
					</>
				)}
				{showZoom && (
					<>
						<Flex gap="small" align="center" justify={vertical ? "center" : undefined}>
							<Button
								size="small"
								icon={<MinusOutlined />}
								disabled={zoom <= MIN_ZOOM}
								onClick={() => onZoomChange(Math.max(MIN_ZOOM, +(zoom - ZOOM_STEP).toFixed(2)))}
							/>
							<Text style={{minWidth: 48, textAlign: "center"}}>
								{Math.round(zoom * 100)}%
							</Text>
							<Button
								size="small"
								icon={<PlusOutlined />}
								disabled={zoom >= MAX_ZOOM}
								onClick={() => onZoomChange(Math.min(MAX_ZOOM, +(zoom + ZOOM_STEP).toFixed(2)))}
							/>
						</Flex>
						<Button
							size="small"
							block={vertical}
							icon={<ExpandOutlined />}
							disabled={zoom === 1}
							onClick={() => onZoomChange(1)}
						>
							适应
						</Button>
					</>
				)}
				{canFullscreen && !immersive && (
					<Button
						size="small"
						block={vertical}
						icon={fullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
						onClick={onToggleFullscreen}
					>
						{fullscreen ? "退出全屏" : "全屏预览"}
					</Button>
				)}
				{canFullscreen && (
					<Button
						size="small"
						block={vertical}
						type={immersive ? "primary" : "default"}
						icon={immersive ? <FullscreenExitOutlined /> : <ArrowsAltOutlined />}
						onClick={onToggleImmersive}
					>
						{immersive ? "退出沉浸" : "沉浸式预览"}
					</Button>
				)}
				{!overlay && (
					<Button size="small" onClick={onClear} disabled={loading || !docType}>
						清除
					</Button>
				)}
				{extra}
			</Flex>
		</Flex>
	);
}

export default function DocumentViewerPage() {
	const {message, modal} = App.useApp();
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [docType, setDocType] = useState<DocType | null>(null);
	const [fileName, setFileName] = useState("");
	const [pdfUrl, setPdfUrl] = useState<string | null>(null);
	const [htmlContent, setHtmlContent] = useState<string | null>(null);
	const [numPages, setNumPages] = useState(0);
	const [pageNumber, setPageNumber] = useState(1);
	const [zoom, setZoom] = useState(1);
	const [docxWarnings, setDocxWarnings] = useState<string[]>([]);
	const [fullscreen, setFullscreen] = useState(false);
	const [immersive, setImmersive] = useState(false);
	const [cardSlot, setCardSlot] = useState<HTMLDivElement | null>(null);
	const [fsSlot, setFsSlot] = useState<HTMLDivElement | null>(null);
	const [immersiveSlot, setImmersiveSlot] = useState<HTMLDivElement | null>(null);
	const [immersiveRoot, setImmersiveRoot] = useState<HTMLDivElement | null>(null);
	const [contentMd5, setContentMd5] = useState<string | null>(null);
	const [scrollRatio, setScrollRatio] = useState(0);
	const [progressHydrated, setProgressHydrated] = useState(false);
	const [loadingTip, setLoadingTip] = useState("解析中…");
	const [progressSavedAt, setProgressSavedAt] = useState<string | null>(null);

	const overlayOpen = fullscreen || immersive;
	/** 全屏/沉浸/普通共用同一 PreviewPane，页码与滚动进度不因切换而丢失 */
	const previewTarget =
		(immersive && immersiveSlot) || (fullscreen && fsSlot) || cardSlot;

	const progressRef = useRef({
		contentMd5: null as string | null,
		fileName: "",
		docType: null as DocType | null,
		pageNumber: 1,
		numPages: 0,
		zoom: 1,
		scrollRatio: 0,
		progressHydrated: false
	});
	progressRef.current = {
		contentMd5,
		fileName,
		docType,
		pageNumber,
		numPages,
		zoom,
		scrollRatio,
		progressHydrated
	};

	useEffect(() => {
		return () => {
			if (pdfUrl) URL.revokeObjectURL(pdfUrl);
		};
	}, [pdfUrl]);

	const flushProgress = async () => {
		const cur = progressRef.current;
		if (!cur.contentMd5 || !cur.docType || !cur.progressHydrated || !cur.fileName) return;
		const saved = browserHistory.saveReading({
			contentMd5: cur.contentMd5,
			fileName: cur.fileName,
			docType: cur.docType,
			pageNumber: cur.pageNumber,
			numPages: cur.numPages,
			zoom: cur.zoom,
			scrollRatio: cur.scrollRatio
		});
		if (saved) {
			setProgressSavedAt(saved.updatedAt);
		}
	};

	useEffect(() => {
		if (!contentMd5 || !docType || !progressHydrated || loading) return;
		const timer = window.setTimeout(() => {
			void flushProgress();
		}, PROGRESS_SAVE_DEBOUNCE_MS);
		return () => window.clearTimeout(timer);
	}, [contentMd5, docType, fileName, pageNumber, numPages, zoom, scrollRatio, progressHydrated, loading]);

	useEffect(() => {
		const onVisibilityChange = () => { if (document.visibilityState === "hidden") void flushProgress(); };
		window.addEventListener("pagehide", flushProgress);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			void flushProgress();
			window.removeEventListener("pagehide", flushProgress);
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, []);

	useEffect(() => {
		if (!fullscreen || immersive) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") setFullscreen(false);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [fullscreen, immersive]);

	useEffect(() => {
		const onFsChange = () => {
			if (!document.fullscreenElement) {
				setImmersive(false);
			}
		};
		document.addEventListener("fullscreenchange", onFsChange);
		document.addEventListener("webkitfullscreenchange", onFsChange as EventListener);
		return () => {
			document.removeEventListener("fullscreenchange", onFsChange);
			document.removeEventListener("webkitfullscreenchange", onFsChange as EventListener);
		};
	}, []);

	const exitImmersive = async () => {
		try {
			await exitBrowserFullscreen();
		} catch {
			/* ignore */
		}
		setImmersive(false);
	};

	const toggleImmersive = () => {
		if (immersive) {
			void exitImmersive();
			return;
		}
		// 保留 fullscreen 状态：从全屏进沉浸时，退出沉浸后回到全屏预览
		const el = immersiveRoot;
		if (!el) {
			message.warning("预览容器未就绪，请重试");
			return;
		}
		setImmersive(true);
		void requestBrowserFullscreen(el).catch(() => {
			message.warning("无法进入浏览器全屏，请检查浏览器权限");
			setImmersive(false);
		});
	};

	const clearPreview = () => {
		void flushProgress();
		void exitBrowserFullscreen().catch(() => undefined);
		setDocType(null);
		setFileName("");
		setPdfUrl(null);
		setHtmlContent(null);
		setNumPages(0);
		setPageNumber(1);
		setZoom(1);
		setError("");
		setDocxWarnings([]);
		setFullscreen(false);
		setImmersive(false);
		setContentMd5(null);
		setScrollRatio(0);
		setProgressHydrated(false);
		setProgressSavedAt(null);
		setLoadingTip("解析中…");
	};

	const handleFile = async (file: File) => {
		const type = detectType(file.name);
		if (!type) {
			message.error("仅支持 PDF、DOCX、DOC 文件");
			return;
		}

		clearPreview();
		setLoading(true);
		setFileName(file.name);
		setDocType(type);
		setProgressHydrated(false);

		try {
			setLoadingTip("计算文件指纹…");
			const md5 = await md5File(file);
			setContentMd5(md5);

			setLoadingTip("读取阅读进度…");
			const saved = browserHistory.getReading(md5);

			setLoadingTip("解析中…");
			if (type === "pdf") {
				setPdfUrl(URL.createObjectURL(file));
			} else {
				const remoteDoc = type === "doc" && browserParsing();
				const result = type === "docx" ? await docx<WordResult>(file)
					: remoteDoc ? await doc<WordResult | null>(file).catch(() => null) : null;
				if (result) {
					if ("error" in result) throw new Error(result.error);
					setHtmlContent(result.html);
					setDocxWarnings(result.warnings ?? []);
				} else {
					if (remoteDoc && !await modal.confirm({
						title: "本地 DOC 解析模块不可用",
						content: "是否将文档发送到当前服务进行预览？",
						okText: "发送文档", cancelText: "取消"
					})) throw new Error("已取消预览，未上传文档");
					const res = await documentViewer.docToHtml(file);
					if (res.code !== 200 || !res.result) throw new Error(res.message || "DOC 转换失败");
					setHtmlContent(res.result.html);
				}
			}

			if (saved) {
				setZoom(saved.zoom || 1);
				setPageNumber(Math.max(1, saved.pageNumber || 1));
				setNumPages(Math.max(0, saved.numPages || 0));
				setScrollRatio(Math.min(1, Math.max(0, saved.scrollRatio || 0)));
				setProgressSavedAt(saved.updatedAt);
				message.success("已恢复上次阅读进度");
			}
			setProgressHydrated(true);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "文件解析失败";
			setError(msg);
			message.error(msg);
			setDocType(null);
			setHtmlContent(null);
			setPdfUrl(null);
			setContentMd5(null);
			setProgressHydrated(false);
		} finally {
			setLoading(false);
			setLoadingTip("解析中…");
		}
	};

	const uploadProps: UploadProps = {
		accept: ".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		showUploadList: false,
		multiple: false,
		beforeUpload: (file) => {
			void handleFile(file);
			return false;
		}
	};

	const hasPreview =
		!!docType &&
		((docType === "pdf" && !!pdfUrl) ||
			((docType === "docx" || docType === "doc") && htmlContent != null));

	const previewProps: PreviewPaneProps = {
		loading,
		loadingTip,
		docType,
		pdfUrl,
		htmlContent,
		pageNumber,
		zoom,
		scrollRatio,
		restoreKey: contentMd5,
		onPdfLoadSuccess: (n) => {
			setNumPages(n);
			setPageNumber((p) => Math.min(Math.max(1, p), n));
		},
		onPdfLoadError: (msg) => setError(msg),
		onScrollRatioChange: setScrollRatio
	};

	const progressHint = (() => {
		if (!contentMd5 || !docType) return null;
		if (docType === "pdf" && numPages > 0) {
			return `阅读进度 ${pageNumber} / ${numPages} 页`;
		}
		if (docType === "pdf") return "阅读进度已跟踪";
		return `阅读进度 ${Math.round(scrollRatio * 100)}%`;
	})();

	const toolbarProps: Omit<ToolbarProps, "fullscreen" | "immersive" | "extra"> = {
		docType,
		fileName,
		loading,
		numPages,
		pageNumber,
		zoom,
		canFullscreen: hasPreview && !loading,
		onPageChange: setPageNumber,
		onZoomChange: setZoom,
		onClear: clearPreview,
		onToggleFullscreen: () => {
			if (immersive) void exitImmersive();
			setFullscreen((v) => !v);
		},
		onToggleImmersive: toggleImmersive
	};

	return (
		<div className="document-viewer-page">
			<Flex align="center" gap="middle" className="document-viewer-page-header shrink-0">
				<Text type="secondary">PDF 本地预览 · DOCX 前端转 HTML · DOC 服务端转换</Text>
			</Flex>

			<Flex className="document-viewer-page-body flex-1" gap="middle">
				<Card className="document-viewer-side-card shrink-0" title="选择文件">
					<Flex vertical gap="middle" className="document-viewer-side-body">
						<Dragger {...uploadProps} disabled={loading} className="document-viewer-dragger">
							<p className="ant-upload-drag-icon">
								<InboxOutlined />
							</p>
							<p className="ant-upload-text">点击或拖拽上传</p>
							<p className="ant-upload-hint">.pdf / .docx / .doc</p>
						</Dragger>

						{fileName && (
							<Flex vertical gap={4}>
								<Text type="secondary">当前：{fileName}</Text>
								{contentMd5 && (
									<Text type="secondary" style={{fontSize: 12}} copyable={{text: contentMd5}}>
										MD5：{contentMd5.slice(0, 8)}…{contentMd5.slice(-8)}
									</Text>
								)}
								{progressHint && (
									<Text type="secondary" style={{fontSize: 12}}>
										{progressHint}
										{progressSavedAt ? " · 已保存到当前浏览器" : ""}
									</Text>
								)}
							</Flex>
						)}

						{error && (
							<Alert
								type="error"
								showIcon
								closable
								message={error}
								onClose={() => setError("")}
							/>
						)}

						{docxWarnings.length > 0 && (
							<Alert
								type="warning"
								showIcon
								message="部分内容可能无法完整还原"
								description={
									<ul style={{margin: 0, paddingLeft: 20}}>
										{docxWarnings.slice(0, 5).map((w, i) => (
											<li key={i}>{w}</li>
										))}
									</ul>
								}
							/>
						)}
					</Flex>
				</Card>

				<Card
					className="document-viewer-preview-card flex-1"
					title={
						<PreviewToolbar
							{...toolbarProps}
							fullscreen={false}
							immersive={false}
						/>
					}
				>
					<div ref={setCardSlot} className="document-viewer-preview-slot">
						{overlayOpen && (
							<Flex justify="center" align="center" className="document-viewer-preview-empty">
								<Text type="secondary">
									{immersive ? "沉浸式预览中…" : "全屏预览中…"}
								</Text>
							</Flex>
						)}
					</div>
				</Card>
			</Flex>

			<Modal
				open={fullscreen && !immersive}
				onCancel={() => setFullscreen(false)}
				footer={null}
				closable={false}
				forceRender
				destroyOnHidden={false}
				width="100vw"
				className="document-viewer-fullscreen-modal"
				style={{top: 0, paddingBottom: 0, maxWidth: "100vw", margin: 0}}
				styles={{
					wrapper: {overflow: "hidden"},
					container: {borderRadius: 0, boxShadow: "none", padding: 0},
					body: {padding: 0, height: "100vh"}
				}}
			>
				<div className="document-viewer-fullscreen">
					<div className="document-viewer-fullscreen-header shrink-0">
						<PreviewToolbar
							{...toolbarProps}
							fullscreen
							immersive={false}
							extra={
								<Button size="small" block onClick={() => setFullscreen(false)}>
									关闭
								</Button>
							}
						/>
					</div>
					<div ref={setFsSlot} className="document-viewer-fullscreen-body document-viewer-preview-slot flex-1" />
				</div>
			</Modal>

			{/* 常挂载，避免 display:none 导致 requestFullscreen 失败 */}
			<div
				ref={setImmersiveRoot}
				className={`document-viewer-immersive-root${immersive ? " is-active" : ""}`}
			>
				<div className="document-viewer-fullscreen document-viewer-immersive">
					<div className="document-viewer-fullscreen-header shrink-0">
						<PreviewToolbar
							{...toolbarProps}
							fullscreen={false}
							immersive
						/>
					</div>
					<div
						ref={setImmersiveSlot}
						className="document-viewer-fullscreen-body document-viewer-preview-slot flex-1"
					/>
				</div>
			</div>

			{previewTarget && createPortal(<PreviewPane {...previewProps} />, previewTarget)}
		</div>
	);
}
