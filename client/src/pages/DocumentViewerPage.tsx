import {useEffect, useRef, useState, type ReactNode, type RefObject} from "react";
import {Link} from "react-router-dom";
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
	ArrowLeftOutlined,
	ExpandOutlined,
	FileTextOutlined,
	FullscreenExitOutlined,
	FullscreenOutlined,
	InboxOutlined,
	MinusOutlined,
	PlusOutlined
} from "@ant-design/icons";
import {Document, Page, pdfjs} from "react-pdf";
import mammoth from "mammoth";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {documentViewer} from "../http";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;

const {Text, Title} = Typography;
const {Dragger} = Upload;

type DocType = "pdf" | "docx" | "doc";

const ZOOM_STEP = 0.1;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const FIT_PAD = 8;

function detectType(name: string): DocType | null {
	const lower = name.toLowerCase();
	if (lower.endsWith(".pdf")) return "pdf";
	if (lower.endsWith(".docx")) return "docx";
	if (lower.endsWith(".doc")) return "doc";
	return null;
}

function useElementSize(ref: RefObject<HTMLElement | null>) {
	const [size, setSize] = useState({width: 0, height: 0});

	useEffect(() => {
		const el = ref.current;
		if (!el) return;

		const update = () => {
			setSize({width: el.clientWidth, height: el.clientHeight});
		};
		update();

		const ro = new ResizeObserver(update);
		ro.observe(el);
		return () => ro.disconnect();
	}, [ref]);

	return size;
}

type PreviewPaneProps = {
	loading: boolean;
	docType: DocType | null;
	pdfUrl: string | null;
	htmlContent: string | null;
	pageNumber: number;
	/** 相对「适应容器」的缩放，1 = 长边贴满 */
	zoom: number;
	onPdfLoadSuccess: (numPages: number) => void;
	onPdfLoadError: (message: string) => void;
};

function PreviewPane({
	loading,
	docType,
	pdfUrl,
	htmlContent,
	pageNumber,
	zoom,
	onPdfLoadSuccess,
	onPdfLoadError
}: PreviewPaneProps) {
	const viewportRef = useRef<HTMLDivElement>(null);
	const viewportSize = useElementSize(viewportRef);
	const [pageSize, setPageSize] = useState<{width: number; height: number} | null>(null);

	useEffect(() => {
		setPageSize(null);
	}, [pdfUrl, pageNumber]);

	if (loading) {
		return (
			<Flex justify="center" align="center" className="document-viewer-preview-empty">
				<Spin size="large" tip="解析中…" />
			</Flex>
		);
	}

	if (docType === "pdf" && pdfUrl) {
		const availW = Math.max(0, viewportSize.width - FIT_PAD * 2);
		const availH = Math.max(0, viewportSize.height - FIT_PAD * 2);
		const fitted = !!(pageSize && availW > 0 && availH > 0);
		const fitScale = fitted
			? Math.min(availW / pageSize.width, availH / pageSize.height)
			: 1;
		const renderScale = fitScale * zoom;

		return (
			<div ref={viewportRef} className="document-viewer-preview-viewport">
				<div
					className="document-viewer-preview-body"
					style={{opacity: fitted ? 1 : 0}}
				>
					<Document
						file={pdfUrl}
						loading={<Spin />}
						onLoadSuccess={({numPages: n}) => onPdfLoadSuccess(n)}
						onLoadError={(err) => onPdfLoadError(err.message || "PDF 加载失败")}
					>
						<Page
							pageNumber={pageNumber}
							scale={renderScale}
							loading={<Spin />}
							renderTextLayer
							renderAnnotationLayer
							onLoadSuccess={(page) => {
								const next = {
									width: page.originalWidth,
									height: page.originalHeight
								};
								setPageSize((prev) =>
									prev && prev.width === next.width && prev.height === next.height
										? prev
										: next
								);
							}}
						/>
					</Document>
				</div>
				{!fitted && (
					<Flex justify="center" align="center" className="document-viewer-preview-fitting">
						<Spin tip="适配尺寸…" />
					</Flex>
				)}
			</div>
		);
	}

	if ((docType === "docx" || docType === "doc") && htmlContent != null) {
		return (
			<div ref={viewportRef} className="document-viewer-preview-viewport">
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
	canFullscreen: boolean;
	onPageChange: (page: number) => void;
	onZoomChange: (zoom: number) => void;
	onClear: () => void;
	onToggleFullscreen: () => void;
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
	canFullscreen,
	onPageChange,
	onZoomChange,
	onClear,
	onToggleFullscreen,
	extra
}: ToolbarProps) {
	const showZoom = !!docType && (docType === "pdf" ? numPages > 0 : true);

	return (
		<Flex justify="space-between" align="center" gap="middle" wrap="wrap" className="document-viewer-toolbar">
			<Flex align="center" gap="small" className="document-viewer-toolbar-title">
				<FileTextOutlined />
				<Text strong ellipsis style={{maxWidth: 280}}>
					{fileName || "预览"}
				</Text>
				{docType && (
					<Text type="secondary" style={{fontSize: 12}}>
						{docType.toUpperCase()}
					</Text>
				)}
			</Flex>
			<Flex wrap="wrap" gap="small" align="center">
				{docType === "pdf" && numPages > 0 && (
					<>
						<Button
							size="small"
							disabled={pageNumber <= 1}
							onClick={() => onPageChange(Math.max(1, pageNumber - 1))}
						>
							上一页
						</Button>
						<Text>
							{pageNumber} / {numPages}
						</Text>
						<Button
							size="small"
							disabled={pageNumber >= numPages}
							onClick={() => onPageChange(Math.min(numPages, pageNumber + 1))}
						>
							下一页
						</Button>
					</>
				)}
				{showZoom && (
					<>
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
						<Button
							size="small"
							icon={<ExpandOutlined />}
							disabled={zoom === 1}
							onClick={() => onZoomChange(1)}
						>
							适应
						</Button>
					</>
				)}
				{canFullscreen && (
					<Button
						size="small"
						icon={fullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
						onClick={onToggleFullscreen}
					>
						{fullscreen ? "退出全屏" : "全屏预览"}
					</Button>
				)}
				{!fullscreen && (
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
	const {message} = App.useApp();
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

	useEffect(() => {
		return () => {
			if (pdfUrl) URL.revokeObjectURL(pdfUrl);
		};
	}, [pdfUrl]);

	useEffect(() => {
		if (!fullscreen) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") setFullscreen(false);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [fullscreen]);

	const clearPreview = () => {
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

		try {
			if (type === "pdf") {
				setPdfUrl(URL.createObjectURL(file));
			} else if (type === "docx") {
				const arrayBuffer = await file.arrayBuffer();
				const result = await mammoth.convertToHtml({arrayBuffer});
				setHtmlContent(result.value);
				const warnings = result.messages
					.filter((m) => m.type === "warning")
					.map((m) => m.message);
				setDocxWarnings(warnings);
			} else {
				const res = await documentViewer.docToHtml(file);
				if (res.code === 200 && res.result) {
					setHtmlContent(res.result.html);
				} else {
					throw new Error(res.message || "DOC 转换失败");
				}
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : "文件解析失败";
			setError(msg);
			message.error(msg);
			setDocType(null);
			setHtmlContent(null);
			setPdfUrl(null);
		} finally {
			setLoading(false);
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
		docType,
		pdfUrl,
		htmlContent,
		pageNumber,
		zoom,
		onPdfLoadSuccess: (n) => {
			setNumPages(n);
			setPageNumber(1);
		},
		onPdfLoadError: (msg) => setError(msg)
	};

	const toolbarProps: Omit<ToolbarProps, "fullscreen" | "extra"> = {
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
		onToggleFullscreen: () => setFullscreen((v) => !v)
	};

	return (
		<div className="document-viewer-page">
			<Flex align="center" gap="middle" className="document-viewer-page-header shrink-0">
				<Link to="/">
					<Button icon={<ArrowLeftOutlined />}>返回</Button>
				</Link>
				<Title level={4} style={{margin: 0}}>
					文档阅读
				</Title>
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
							<Text type="secondary">
								当前：{fileName}
							</Text>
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
						/>
					}
				>
					{fullscreen ? (
						<Flex justify="center" align="center" className="document-viewer-preview-empty">
							<Text type="secondary">全屏预览中…</Text>
						</Flex>
					) : (
						<PreviewPane {...previewProps} />
					)}
				</Card>
			</Flex>

			<Modal
				open={fullscreen}
				onCancel={() => setFullscreen(false)}
				footer={null}
				closable={false}
				destroyOnHidden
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
							extra={
								<Button size="small" onClick={() => setFullscreen(false)}>
									关闭
								</Button>
							}
						/>
					</div>
					<div className="document-viewer-fullscreen-body flex-1">
						<PreviewPane {...previewProps} />
					</div>
				</div>
			</Modal>
		</div>
	);
}
