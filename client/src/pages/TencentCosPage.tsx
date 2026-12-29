import {ReloadOutlined, ShareAltOutlined} from "@ant-design/icons";
import {useConnectionSharing, sharedName, useRefreshOnReturn} from "./connectionSharing";
import {useDataImportSuccess} from "../utils/dataImport.ts";
import {userStorage} from "../utils/userStorage.ts";
import {useState, useRef, useEffect, useCallback, useMemo} from "react";
import {
	notification,
	Modal,
	Select,
	Checkbox,
	InputNumber,
	Button,
	Descriptions,
	Input,
	Space,
	Progress,
	Tag,
	Popconfirm,
	Spin,
	Flex,
	Typography,
	Breadcrumb,
	Card,
	List,
	Form,
	message,
	ColorPicker
} from "antd";
import {
	FileOutlined,
	DeleteOutlined,
	LockOutlined,
	UnlockOutlined,
	PlayCircleOutlined,
	FolderOutlined,
	HomeOutlined,
	PlusOutlined,
	EditOutlined,
	EyeOutlined
} from "@ant-design/icons";
import {useVirtualizer} from "@tanstack/react-virtual";
import {tencentCos} from "../http";
import {browserParsing} from "../parsing/dispatch.ts";
import {utils} from "../utils";
import {
	ConvertedImages,
	DEFAULT_IMAGE_CONVERT_CONFIG,
	cloneConvertConfig,
	isConvertibleImageFile,
	fileMatchesConvertFormat,
	CONVERT_FORMAT_OPTIONS,
	matteHexFromPicker,
	type ImageConvertConfig
} from "../utils/cosImageConvert.ts";
import {buildCosUploadExportResults} from "../utils/cosUploadExport.ts";
import {downloadJsonFile} from "../utils/jsonFile.ts";
import StaticSiteUploadModal from "../components/tencentCos/StaticSiteUploadModal.tsx";
import {ConversionPreview, CosPreviewQueue, freezeUploadBatch, originalPreview, UploadDefaults} from "../utils/cosPreview.ts";
const ITEM_HEIGHT = 56;
const ITEM_GAP = 10;

function breadcrumbCacheKey(connectionId: string) {
	return `t_cos_${connectionId}_breadcrumb`;
}

function deleteLockedStorageKey(connectionId: string) {
	return `t_cos_${connectionId}_delete_locked`;
}

function selectedDomainStorageKey(connectionId: string, bucket: string) {
	return `t_cos_${connectionId}_${bucket}_selected_domain`;
}

function parseCustomDomainJson(text: string): TencentCos.CosCustomDomainMap {
	const trimmed = text.trim();
	if (!trimmed) return {};
	const parsed = JSON.parse(trimmed) as unknown;
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("customDomain JSON 格式无效");
	}
	return parsed as TencentCos.CosCustomDomainMap;
}

export default function TencentCosPage() {
	const [pageLoading, setPageLoading] = useState(true);
	const share = useConnectionSharing("cos");
	const [connections, setConnections] = useState<TencentCos.CosConnection[]>([]);
	const [activeId, setActiveId] = useState("");
	const connectionSeq = useRef(0);
	const refreshConnections = useCallback(async () => {
		const seq = ++connectionSeq.current;
		const res = await tencentCos.listConnections();
		if (seq !== connectionSeq.current) return;
		if (res.code === 200 && res.result) {
			const list = res.result;
			setConnections(list);
			setActiveId(prev => list.some(c => c.id === prev) ? prev : list[0]?.id ?? "");
		} else {
			message.error(res.message || "加载 COS 连接失败");
		}
	}, []);

	useRefreshOnReturn(refreshConnections);
	useEffect(() => {
		refreshConnections().finally(() => setPageLoading(false));
		// eslint-disable-next-line react-hooks/exhaustive-deps -- initial load only
	}, []);

	if (pageLoading) {
		return <Flex justify="center" style={{padding: 48}}><Spin size="large" /></Flex>;
	}

	const active = connections.find(item => item.id === activeId);
	// Pending actions and async callbacks belong to one connection version only.
	const key = active && share.received(active) ? [active.id, active.updateAt] : [activeId];
	return <CosWorkspace key={JSON.stringify(key)} connections={connections} activeId={activeId}
		setActiveId={setActiveId} refreshConnections={refreshConnections} />;
}

function CosWorkspace({connections, activeId, setActiveId, refreshConnections}: {
	connections: TencentCos.CosConnection[];
	activeId: string;
	setActiveId: (id: string) => void;
	refreshConnections: () => Promise<void>;
}) {
	const share = useConnectionSharing("cos");
	const browseSeq = useRef(0);
	const [connModalOpen, setConnModalOpen] = useState(false);
	const [editingConn, setEditingConn] = useState<TencentCos.CosConnection | null>(null);
	const [connForm] = Form.useForm<{
		name: string;
		secretId?: string;
		secretKey?: string;
		customDomainJson?: string;
	}>();

	const resetCosBrowseState = useCallback(() => {
		browseSeq.current++;
		setLoadingMore(false);
		setBuckets([]);
		setCurrentBucket("");
		setCurrentRegion("");
		setSearchKeyword("");
		setPrefix("");
		setFolders([]);
		setFiles([]);
		setNextMarker("");
		setHasMore(false);
	}, []);

	const openConnModal = (conn?: TencentCos.CosConnection) => {
		setEditingConn(conn ?? null);
		connForm.setFieldsValue(conn ? {
			name: conn.name,
			secretId: "",
			secretKey: "",
			customDomainJson: JSON.stringify(conn.customDomain ?? {}, null, 2)
		} : {
			name: "",
			secretId: "",
			secretKey: "",
			customDomainJson: "{}"
		});
		setConnModalOpen(true);
	};

	const saveConnection = async () => {
		const values = await connForm.validateFields();
		let customDomain: TencentCos.CosCustomDomainMap;
		try {
			customDomain = parseCustomDomainJson(values.customDomainJson ?? "{}");
		} catch {
			message.error("自定义域名 JSON 格式无效");
			return;
		}
		const payload: TencentCos.CosConnectionInput = {
			name: values.name,
			customDomain
		};
		if (values.secretId?.trim()) payload.secretId = values.secretId.trim();
		if (values.secretKey?.trim()) payload.secretKey = values.secretKey.trim();
		if (!editingConn) {
			if (!payload.secretId || !payload.secretKey) {
				message.error("新建连接需填写 SecretId 与 SecretKey");
				return;
			}
		}
		const res = editingConn
			? await tencentCos.updateConnection(editingConn.id, payload)
			: await tencentCos.createConnection(payload);
		if (res.code === 200) {
			message.success("已保存");
			setConnModalOpen(false);
			await refreshConnections();
			if (res.result) setActiveId(res.result.id);
		} else {
			message.error(res.message);
		}
	};

	const removeConnection = async (id: string) => {
		const res = await tencentCos.deleteConnection(id);
		if (res.code === 200) {
			message.success("已删除");
			if (activeId === id) {
				resetCosBrowseState();
				setActiveId("");
			}
			await refreshConnections();
		} else {
			message.error(res.message);
		}
	};

	// 存储桶相关
	const [buckets, setBuckets] = useState<TencentCos.BucketItem[]>([]);
	const [currentBucket, setCurrentBucket] = useState<string>("");
	const [currentRegion, setCurrentRegion] = useState<string>("");
	const [searchKeyword, setSearchKeyword] = useState<string>("");

	// 路径相关
	const [prefix, setPrefix] = useState<string>(""); // 当前文件夹路径
	const [folders, setFolders] = useState<TencentCos.CommonPrefixes[]>([]);
	const [files, setFiles] = useState<TencentCos.CosObject[]>([]);

	// 分页相关
	const [nextMarker, setNextMarker] = useState<string>("");
	const [hasMore, setHasMore] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const PAGE_SIZE = 100;

	// UI 状态
	const [loading, setLoading] = useState(false);
	const [deleteLocked, setDeleteLocked] = useState(true);
	const fileInputRef = useRef<HTMLInputElement>(null);

	// 上传弹窗相关
	const [uploadModalVisible, setUploadModalVisible] = useState(false);
	const [staticSiteOpen, setStaticSiteOpen] = useState(false);
	const [renamePrefix, setRenamePrefix] = useState("");
	const [randomName, setRandomName] = useState(true);
	const [uploadConfirm, uploadConfirmContext] = Modal.useModal();
	const [globalConvert, setGlobalConvert] = useState<ImageConvertConfig>(DEFAULT_IMAGE_CONVERT_CONFIG);
	const convertSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [uploadFiles, setUploadFiles] = useState<UploadFileItem[]>([]);
	const [uploading, setUploading] = useState(false);
	const [uploadAttempted, setUploadAttempted] = useState(false);
	// 默认域名类型-名称
	const DomainNameMap = Object.freeze({
		REST: "默认域名",
		ACCELERATE: "全球加速域名"
	});
	// 默认域名列表
	const defaultDomains = Object.freeze([
		{
			Name: DomainNameMap.REST,
			Status: "ENABLED",
			Type: "REST"
		},
		{
			Name: DomainNameMap.ACCELERATE,
			Status: "ENABLED",
			Type: "ACCELERATE"
		}] as TencentCos.DomainRule[]);
	const [uploadDomains, setUploadDomains] = useState<TencentCos.DomainRule[]>([]);
	const [uploadSelectedDomain, setUploadSelectedDomain] = useState<string>(DomainNameMap.REST);
	const [uploadWithSignature, setUploadWithSignature] = useState(false);
	const [uploadExpireValue, setUploadExpireValue] = useState(30);
	const [uploadExpireUnit, setUploadExpireUnit] = useState<"minutes" | "hours" | "days">("minutes");
	const [previewImage, setPreviewImage] = useState<string | null>(null);
	const [previewVideo, setPreviewVideo] = useState<string | null>(null);
	const [convertOriginalId, setConvertOriginalId] = useState<string | null>(null);
	const convertPreviewOriginal = originalPreview(uploadFiles, convertOriginalId);
	const [convertPreviewUrl, setConvertPreviewUrl] = useState<string | null>(null);
	const [convertPreviewingId, setConvertPreviewingId] = useState<string | null>(null);

	const mounted = useRef(true);
	const [previews] = useState(() => new CosPreviewQueue((id, preview, dimensions) => {
		setUploadFiles(prev => prev.map(item => item.id === id ? {...item, preview, dimensions} : item));
	}));
	const [converted] = useState(() => new ConvertedImages());
	const [conversion] = useState(() => new ConversionPreview());
	const [uploadDefaults] = useState(() => new UploadDefaults());
	useEffect(() => () => {
		if (convertPreviewUrl) URL.revokeObjectURL(convertPreviewUrl);
	}, [convertPreviewUrl]);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			browseSeq.current++;
			uploadDefaults.close();
			previews.clear();
			converted.clear();
		};
	}, [previews, uploadDefaults, converted]);

	interface UploadFileItem {
		id: string;
		file: File;
		preview: string;
		status: "pending" | "uploading" | "success" | "error";
		progress: number;
		url?: string;
		Bucket?: string;
		Region?: string;
		Key?: string;
		errorMsg?: string;
		dimensions?: string;
		mediaType?: "image" | "video";
		convert: ImageConvertConfig;
		convertCustomized: boolean;
	}

	// 弹窗相关
	const [modalVisible, setModalVisible] = useState(false);
	const [selectedFile, setSelectedFile] = useState<TencentCos.CosObject | null>(null);
	const [domains, setDomains] = useState<TencentCos.DomainRule[]>([]);
	const [selectedDomain, setSelectedDomain] = useState(DomainNameMap.REST);
	const [withSignature, setWithSignature] = useState(false);
	const [expireValue, setExpireValue] = useState(30);
	const [expireUnit, setExpireUnit] = useState<"minutes" | "hours" | "days">("minutes");
	const [generatedUrl, setGeneratedUrl] = useState("");

	// 创建文件夹弹窗相关
	const [createFolderModalVisible, setCreateFolderModalVisible] = useState(false);
	const [createFolderName, setCreateFolderName] = useState("");
	const [createFolderLoading, setCreateFolderLoading] = useState(false);

	// 获取桶的生成链接域名缓存key
	function getSelectedDomainStorageKey() {
		return selectedDomainStorageKey(activeId, currentBucket);
	}

	// 保存面包屑状态到 localStorage
	const saveBreadcrumbCache = useCallback((bucket: string, region: string, prefixPath: string) => {
		if (!activeId) return;
		userStorage.setItem(breadcrumbCacheKey(activeId), JSON.stringify({
			bucket,
			region,
			prefix: prefixPath
		}));
	}, [activeId]);

	// 清除面包屑缓存
	const clearBreadcrumbCache = useCallback(() => {
		if (!activeId) return;
		userStorage.removeItem(breadcrumbCacheKey(activeId));
	}, [activeId]);

	useEffect(() => {
		if (!activeId) {
			setDeleteLocked(true);
			return;
		}
		setDeleteLocked(!(userStorage.getItem(deleteLockedStorageKey(activeId)) === "false"));
	}, [activeId]);

	// 获取存储桶列表
	const loadBuckets = useCallback(async (connId: string) => {
		setLoading(true);

		const seq = ++browseSeq.current;
		const res = await tencentCos.getService(connId);
		if (seq !== browseSeq.current) return;
		const bucketList = res?.result?.Buckets || [];
		setBuckets(bucketList);
		setLoading(false);

		if (res.code !== 200) {
			notification.error({
				title: "提示",
				description: res.message || "获取存储桶列表失败"
			});
			return;
		}

		// 恢复面包屑缓存
		try {
			const cache = userStorage.getItem(breadcrumbCacheKey(connId));
			if (cache) {
				const {bucket, region, prefix: cachedPrefix} = JSON.parse(cache);
				// 验证缓存的桶是否存在于当前桶列表中
				if (bucket && region && bucketList.some((b: TencentCos.BucketItem) => b.Name === bucket)) {
					setCurrentBucket(bucket);
					setCurrentRegion(region);
					setPrefix(cachedPrefix || "");
					loadFiles(connId, bucket, region, cachedPrefix || "", true, undefined, "");
				} else {
					clearBreadcrumbCache();
				}
			}
		} catch {
			clearBreadcrumbCache();
		}
	}, [clearBreadcrumbCache]);

	useEffect(() => {
		resetCosBrowseState();
		if (!activeId) return;
		void loadBuckets(activeId);
	}, [activeId]); // eslint-disable-line react-hooks/exhaustive-deps -- reload on connection switch only

	useDataImportSuccess("cos", ({overwritten}) => {
		for (const connection of connections) {
			if (share.received(connection) || !overwritten.cos?.includes(connection.name)) continue;
			userStorage.removeItem(deleteLockedStorageKey(connection.id));
			userStorage.removeItem(breadcrumbCacheKey(connection.id));
		}
		void refreshConnections();
		const active = connections.find(c => c.id === activeId);
		if (active && !share.received(active) && overwritten.cos?.includes(active.name)) {
			resetCosBrowseState();
			setDeleteLocked(true);
			void loadBuckets(active.id);
		}
	});

	// 选择存储桶
	const selectBucket = async (bucket: TencentCos.BucketItem) => {
		setCurrentBucket(bucket.Name);
		setCurrentRegion(bucket.Location);
		setPrefix("");
		setFolders([]);
		setFiles([]);
		setNextMarker("");
		setHasMore(false);
		setSearchKeyword("");
		saveBreadcrumbCache(bucket.Name, bucket.Location, "");
		await loadFiles(activeId, bucket.Name, bucket.Location, "", true, undefined, "");
	};

	// 加载文件列表
	const loadFiles = async (
		connId: string,
		bucket: string,
		region: string,
		prefixPath: string,
		isRefresh: boolean = false,
		marker?: string,
		keyword?: string
	) => {
		if (isRefresh) {
			setLoading(true);
			setFolders([]);
			setFiles([]);
			setNextMarker("");
			setHasMore(false);
		} else {
			setLoadingMore(true);
		}

		const seq = ++browseSeq.current;
		const res = await tencentCos.fileList({
			connectionId: connId,
			Bucket: bucket,
			Region: region,
			Prefix: prefixPath,
			MaxKeys: PAGE_SIZE,
			Delimiter: "/",
			Marker: marker || "",
			SearchKeyword: keyword?.trim() || void 0
		});

		if (seq !== browseSeq.current) return;
		if (res.success) {
			const newFolders = res.result.CommonPrefixes || [];
			const newFiles = res.result.Contents || [];
			const isTruncated = res.result.IsTruncated === "true";
			const newMarker = res.result.NextMarker || "";

			if (isRefresh) {
				setFolders(newFolders);
				setFiles(newFiles);
			} else {
				setFolders(prev => [...prev, ...newFolders]);
				setFiles(prev => [...prev, ...newFiles]);
			}
			setNextMarker(newMarker);
			setHasMore(isTruncated);
		} else {
			notification.error({
				title: "提示",
				description: "获取文件列表失败"
			});
		}

		setLoading(false);
		setLoadingMore(false);
	};

	// 加载更多
	const loadMore = useCallback(() => {
		if (hasMore && !loadingMore && !loading && currentBucket && activeId) {
			void loadFiles(activeId, currentBucket, currentRegion, prefix, false, nextMarker, searchKeyword);
		}
	}, [hasMore, loadingMore, loading, currentBucket, currentRegion, prefix, nextMarker, searchKeyword, activeId]);

	const refreshList = async () => {
		if (currentBucket && activeId) {
			await loadFiles(activeId, currentBucket, currentRegion, prefix, true, undefined, searchKeyword);
		} else if (activeId) {
			setSearchKeyword("");
			setCurrentBucket("");
			setCurrentRegion("");
			setPrefix("");
			setFolders([]);
			setFiles([]);
			setNextMarker("");
			setHasMore(false);
			setBuckets([]);
			await loadBuckets(activeId);
		}
	};

	// 进入文件夹
	const enterFolder = async (folderPrefix: string) => {
		setPrefix(folderPrefix);
		setNextMarker("");
		setHasMore(false);
		setSearchKeyword("");
		saveBreadcrumbCache(currentBucket, currentRegion, folderPrefix);
		await loadFiles(activeId, currentBucket, currentRegion, folderPrefix, true, undefined, "");
	};

	// 面包屑导航 - 返回指定层级
	const navigateTo = async (index: number) => {
		// 返回桶列表
		if (index === -1) {
			setSearchKeyword("");
			setCurrentBucket("");
			setCurrentRegion("");
			setPrefix("");
			setFolders([]);
			setFiles([]);
			setNextMarker("");
			setHasMore(false);
			clearBreadcrumbCache();
		} else {
			const parts = prefix.split("/").filter(Boolean);
			let newPrefix = index === -2 ? "" : parts.slice(0, index + 1).join("/");
			newPrefix = newPrefix ? newPrefix + "/" : newPrefix;
			setPrefix(newPrefix);
			setNextMarker("");
			setHasMore(false);
			setSearchKeyword("");
			saveBreadcrumbCache(currentBucket, currentRegion, newPrefix);
			await loadFiles(activeId, currentBucket, currentRegion, newPrefix, true, undefined, "");
		}
	};

	// 获取面包屑路径
	const getBreadcrumbPaths = () => {
		if (!prefix) return [];
		return prefix.split("/").filter(Boolean);
	};

	const applyGlobalConvert = (next: ImageConvertConfig) => {
		if (conversion.invalidate()) closeConvertPreview();
		setGlobalConvert(next);
		setUploadFiles(prev => prev.map(f =>
			f.convertCustomized || f.status === "uploading" || f.status === "success" || f.status === "error"
				? f
				: {...f, convert: cloneConvertConfig(next)}
		));
	};

	// 打开上传弹窗
	const openUploadModal = async () => {
		const session = uploadDefaults.open();
		previews.clear();
		converted.clear();
		setUploadDomains([]);
		setUploadSelectedDomain(DomainNameMap.REST);
		setUploadFiles([]);
		setUploadWithSignature(false);
		setUploadExpireValue(30);
		setUploadExpireUnit("minutes");
		setUploadAttempted(false);
		setUploadModalVisible(true);
		void loadUploadDomains(session);
		if (!session.acceptConfig()) return;

		try {
			const cfgRes = await tencentCos.getImageConvertConfig();
			if (!session.acceptConfig()) return;
			if (cfgRes.success && cfgRes.result) {
				applyGlobalConvert(cfgRes.result);
			} else {
				applyGlobalConvert(DEFAULT_IMAGE_CONVERT_CONFIG);
				if (!cfgRes.success) {
					notification.warning({title: "提示", description: cfgRes.message || "读取转换配置失败，已用默认值"});
				}
			}
		} catch {
			if (session.acceptConfig()) applyGlobalConvert(DEFAULT_IMAGE_CONVERT_CONFIG);
		}
	};

	const loadUploadDomains = async (session: ReturnType<UploadDefaults["open"]>) => {
		try {
			const res = await tencentCos.getBucketDomain({
				connectionId: activeId,
				Bucket: currentBucket,
				Region: currentRegion
			});
			if (!session.active()) return;
			const domainList = (res.result?.DomainRule ?? []).filter((item: TencentCos.DomainRule) => item.Status === "ENABLED");
			setUploadDomains(domainList);
			if (!session.acceptDomain()) return;
			const cacheDomain = userStorage.getItem(getSelectedDomainStorageKey());
			if (cacheDomain && [...defaultDomains, ...domainList].some(item => item.Name === cacheDomain)) {
				setUploadSelectedDomain(cacheDomain);
			}
		} catch {
			// ignore
		}
	};

	// 关闭上传弹窗
	const closeUploadModal = () => {
		uploadDefaults.close();
		setUploadModalVisible(false);
		previews.clear();
		converted.clear();
		setUploadFiles([]);
		setUploadDomains([]);
		setUploadAttempted(false);
		closeConvertPreview();
	};

	const persistGlobalConvert = (next: ImageConvertConfig, immediate: boolean) => {
		const finishSave = uploadDefaults.editConfig();
		applyGlobalConvert(next);
		const save = () => {
			void tencentCos.saveImageConvertConfig(next).then(res => {
				if (!res.success) {
					notification.warning({title: "提示", description: res.message || "保存转换配置失败"});
				}
			}).finally(finishSave);
		};
		if (convertSaveTimer.current) clearTimeout(convertSaveTimer.current);
		if (immediate) save();
		else convertSaveTimer.current = setTimeout(save, 300);
	};

	const patchFileConvert = (id: string, patch: Partial<ImageConvertConfig>) => {
		if (conversion.invalidate(id)) closeConvertPreview();
		setUploadFiles(prev => prev.map(f => f.id !== id ? f : {
			...f,
			convertCustomized: true,
			convert: {...f.convert, ...patch}
		}));
	};

	const resetFileConvert = (id: string) => {
		if (conversion.invalidate(id)) closeConvertPreview();
		setUploadFiles(prev => prev.map(f => f.id !== id ? f : {
			...f,
			convertCustomized: false,
			convert: cloneConvertConfig(globalConvert)
		}));
	};

	const closeConvertPreview = () => {
		conversion.clear();
		setConvertPreviewingId(null);
		setConvertOriginalId(null);
		setConvertPreviewUrl(null);
	};

	const previewConvertedFile = async (item: UploadFileItem) => {
		if (item.convert.format === "none") return;
		if (fileMatchesConvertFormat(item.file, item.convert.format)) return;
		const isCurrent = conversion.start(item);
		setConvertPreviewingId(item.id);
		const cached = converted.get(item.file, item.convert);
		const res = cached ? {ok: true as const, blob: cached} : await tencentCos.previewConvert(item.file, item.convert, async () => {
			if (!mounted.current || !isCurrent()) return false;
			const accepted = await uploadConfirm.confirm({
				title: "本地转换失败",
				content: "是否将原图发送到当前服务进行预览？",
				okText: "发送原图", cancelText: "取消"
			});
			return accepted && mounted.current && isCurrent();
		});
		if (!mounted.current || !isCurrent()) return;
		setConvertPreviewingId(null);
		if (!res.ok) {
			conversion.clear();
			notification.error({title: "预览失败", description: res.message});
			return;
		}
		setConvertOriginalId(item.id);
		if (!cached) converted.put(item.file, item.convert, res.blob);
		setConvertPreviewUrl(URL.createObjectURL(res.blob));
	};

	// 格式化文件大小（数字）
	const formatFileSize = (bytes: number) => {
		if (bytes < 1024) return bytes + " B";
		if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(2) + " KB";
		return (bytes / (1024 * 1024)).toFixed(2) + " MB";
	};

	// 判断是否为图片
	const isImage = (type: string) => type.startsWith("image/")
		&& !["vnd.adobe.photoshop"].some(item => type.includes(item));

	// 判断是否为视频
	const isVideo = (type: string) => type.startsWith("video/");

	// 处理文件选择
	const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
		const files = e.target.files;
		if (!files) return;
		addFiles(Array.from(files));
		e.target.value = "";
	};

	// 处理拖放
	const handleDrop = (e: React.DragEvent) => {
		e.preventDefault();
		const files = Array.from(e.dataTransfer.files);
		addFiles(files);
	};

	const addFiles = (files: File[]) => {
		const newFiles: UploadFileItem[] = files.map(file => ({
			id: Date.now().toString() + Math.random().toString(36).slice(2),
			file,
			preview: "",
			status: "pending",
			progress: 0,
			mediaType: isImage(file.type) ? "image" : isVideo(file.type) ? "video" : undefined,
			convert: cloneConvertConfig(globalConvert),
			convertCustomized: false
		}));
		setUploadFiles(prev => [...prev, ...newFiles]);
		for (const item of newFiles) {
			if (item.mediaType) previews.add(item.id, item.file, item.mediaType);
		}
	};

	const removeFile = (id: string) => {
		previews.remove(id);
		const removed = uploadFiles.find(f => f.id === id);
		if (removed) converted.remove(removed.file);
		if (conversion.invalidate(id)) closeConvertPreview();
		setUploadFiles(prev => prev.filter(f => f.id !== id));
	};

	// 计算上传URL有效期秒数
	const getUploadExpireSeconds = () => {
		switch (uploadExpireUnit) {
			case "minutes":
				return uploadExpireValue * 60;
			case "hours":
				return uploadExpireValue * 3600;
			case "days":
				return uploadExpireValue * 86400;
		}
	};

	// 构建上传URL配置
	const buildUploadUrlConfig = (): {
		Sign?: boolean;
		Expires?: number;
		UseAccelerate?: boolean;
		Domain?: string;
	} | undefined => {
		return {
			Sign: uploadWithSignature,
			Expires: uploadWithSignature ? getUploadExpireSeconds() : void 0,
			UseAccelerate: uploadSelectedDomain === DomainNameMap.ACCELERATE,
			// @ts-ignore
			Domain: [DomainNameMap.REST, DomainNameMap.ACCELERATE].includes(uploadSelectedDomain) ? void 0 : uploadSelectedDomain
		};
	};

	// 执行上传
	const doUpload = async () => {
		const pendingFiles = uploadFiles.filter(f => f.status === "pending");
		if (uploading || pendingFiles.length === 0 || !activeId) return;

		uploadDefaults.freezeDefaults();
		const batch = freezeUploadBatch(pendingFiles);
		const urlConfig = buildUploadUrlConfig();
		setUploadSelectedDomain(uploadSelectedDomain);
		setGlobalConvert(globalConvert);
		setUploadFiles(batch.syncSettings);
		setUploadAttempted(true);
		setUploading(true);

		for (const item of batch.files) {
			if (!mounted.current) return;
			// 更新状态为上传中
			setUploadFiles(prev => prev.map(f =>
				f.id === item.id ? {...f, status: "uploading", progress: 0} : f
			));

			try {
				const uploadParams = {
					connectionId: activeId,
					Bucket: currentBucket,
					Region: currentRegion,
					Prefix: prefix,
					...converted.upload(item.file, item.convert),
					renamePrefix: renamePrefix,
					randomName,
					urlConfig
				};
				let res = await tencentCos.uploadFile(uploadParams);
				if (!mounted.current) return;
				if (!randomName && res.code === 409 && res.result?.conflict) {
					const overwrite = await uploadConfirm.confirm({
						title: "目标目录中已存在同名文件",
						content: <div><p>{res.result.conflict.key}</p><p>是否覆盖该文件？取消将跳过此文件，继续上传其他文件。</p></div>,
						okText: "覆盖上传", cancelText: "跳过此文件", okButtonProps: {danger: true}, mask: {closable: false}
					});
					if (!mounted.current) return;
					if (!overwrite) {
						setUploadFiles(prev => prev.map(f => f.id === item.id ? {...f, status: "pending", progress: 0} : f));
						continue;
					}
					res = await tencentCos.uploadFile({...uploadParams, overwrite: true});
				}

				if (res.success && res.result?.files?.[0]) {
					converted.remove(item.file);
					setUploadFiles(prev => prev.map(f =>
						f.id === item.id ? {
							...f,
							status: "success",
							progress: 100,
							url: res.result.files[0].data.url || res.result.files[0].data.Location,
							Bucket: res.result.files[0].options.Bucket,
							Region: res.result.files[0].options.Region,
							Key: res.result.files[0].options.Key
						} : f
					));
				} else {
					setUploadFiles(prev => prev.map(f =>
						f.id === item.id ? {
							...f,
							status: "error",
							errorMsg: res.message || "上传失败"
						} : f
					));
				}
			} catch (err: any) {
				setUploadFiles(prev => prev.map(f =>
					f.id === item.id ? {
						...f,
						status: "error",
						errorMsg: err.message || "上传失败"
					} : f
				));
			}
		}

		if (!mounted.current) return;
		setUploading(false);
		await loadFiles(activeId, currentBucket, currentRegion, prefix, true, undefined, searchKeyword);
	};

	// 复制上传后的URL
	const copyUploadUrl = (url: string) => {
		utils.copyToClipboard(url).then(() => {
			notification.success({
				title: "提示",
				description: "已复制到剪贴板"
			});
		});
	};

	// 重新生成已上传文件的URL
	const regenerateUrls = async () => {
		const successFiles = uploadFiles.filter(f => f.status === "success" && f.Key);
		if (successFiles.length === 0) {
			notification.warning({
				title: "提示",
				description: "没有已上传成功的文件"
			});
			return;
		}

		setUploading(true);

		for (const item of successFiles) {
			try {
				const res = await tencentCos.getUrl({
					connectionId: activeId,
					Bucket: item.Bucket!,
					Region: item.Region!,
					Key: item.Key!,
					Sign: uploadWithSignature,
					Expires: uploadWithSignature ? getUploadExpireSeconds() : void 0,
					UseAccelerate: uploadSelectedDomain === DomainNameMap.ACCELERATE,
					Method: "GET",
					// @ts-ignore
					Domain: [DomainNameMap.REST, DomainNameMap.ACCELERATE].includes(uploadSelectedDomain) ? void 0 : uploadSelectedDomain
				});

				if (res.success && res.result?.Url) {
					setUploadFiles(prev => prev.map(f =>
						f.id === item.id ? {...f, url: res.result.Url} : f
					));
				}
			} catch {
				// ignore
			}
		}

		setUploading(false);
		notification.success({
			title: "提示",
			description: "URL已重新生成"
		});
	};

	// 获取上传按钮文本
	const getUploadButtonText = () => {
		const pendingCount = uploadFiles.filter(f => f.status === "pending").length;
		const totalCount = uploadFiles.length;

		if (totalCount === 0 || pendingCount === totalCount) {
			return "开始上传";
		}
		return "继续上传";
	};

	const downloadUploadResults = () => {
		const rows = buildCosUploadExportResults(uploadFiles.map(item => ({
			fileName: item.file.name,
			status: item.status,
			url: item.url
		})));
		downloadJsonFile("cos-upload-results.json", JSON.stringify(rows, null, 2));
	};

	// 删除文件
	const handleDelete = async (key: string) => {
		if (!activeId) return;
		setLoading(true);
		const res = await tencentCos.deleteFile({
			connectionId: activeId,
			Bucket: currentBucket,
			Region: currentRegion,
			Key: key
		});
		if (res.code === 200) {
			notification.success({
				title: "提示",
				description: "删除成功"
			});
			await loadFiles(activeId, currentBucket, currentRegion, prefix, true, undefined, searchKeyword);
		} else {
			notification.error({
				title: "提示",
				description: res.message || "删除失败"
			});
		}
		setLoading(false);
	};

	// 打开创建文件夹弹窗
	const openCreateFolderModal = () => {
		setCreateFolderName("");
		setCreateFolderModalVisible(true);
	};

	// 关闭创建文件夹弹窗
	const closeCreateFolderModal = () => {
		setCreateFolderModalVisible(false);
		setCreateFolderName("");
	};

	// 创建文件夹
	const handleCreateFolder = async () => {
		if (!activeId) return;
		const folderName = createFolderName.trim();
		if (!folderName) {
			notification.warning({
				title: "提示",
				description: "请输入文件夹名称"
			});
			return;
		}

		// 过滤非法字符
		if (/[<>:"/\\|?*]/.test(folderName)) {
			notification.error({
				title: "提示",
				description: "文件夹名称包含非法字符"
			});
			return;
		}

		setCreateFolderLoading(true);
		const res = await tencentCos.createFolder({
			connectionId: activeId,
			Bucket: currentBucket,
			Region: currentRegion,
			Key: prefix + folderName
		});

		setCreateFolderLoading(false);

		if (res.code === 200) {
			notification.success({
				title: "提示",
				description: "文件夹创建成功"
			});
			closeCreateFolderModal();
			await loadFiles(activeId, currentBucket, currentRegion, prefix, true, undefined, searchKeyword);
		} else {
			notification.error({
				title: "提示",
				description: res.message || "创建文件夹失败"
			});
		}
	};

	// 打开获取URL弹窗
	const openUrlModal = async (file: TencentCos.CosObject) => {
		setSelectedFile(file);
		setDomains([]);
		setWithSignature(false);
		setExpireValue(30);
		setExpireUnit("minutes");
		setGeneratedUrl("");
		setModalVisible(true);

		// 获取域名列表
		try {
			const res = await tencentCos.getBucketDomain({
				connectionId: activeId,
				Bucket: currentBucket,
				Region: currentRegion
			});
			if (res.result?.DomainRule) {
				const domainList = res.result.DomainRule.filter((item: TencentCos.DomainRule) => item.Status === "ENABLED");
				setDomains(domainList);
				const cacheDomain = userStorage.getItem(getSelectedDomainStorageKey());
				if (cacheDomain && domainList.some(item => item.Name === cacheDomain)) {
					// @ts-ignore
					setSelectedDomain(cacheDomain);
				} else {
					setSelectedDomain(DomainNameMap.REST);
				}
			}
		} catch {
			// ignore
		}
	};

	// 关闭弹窗
	const closeModal = () => {
		setModalVisible(false);
		setSelectedFile(null);
		setDomains([]);
		setGeneratedUrl("");
	};

	// 计算有效期秒数
	const getExpireSeconds = () => {
		switch (expireUnit) {
			case "minutes":
				return expireValue * 60;
			case "hours":
				return expireValue * 3600;
			case "days":
				return expireValue * 86400;
		}
	};

	// 生成URL
	const generateUrl = async () => {
		if (!selectedFile || !activeId) {
			return "";
		}

		setLoading(true);
		const res = await tencentCos.getUrl({
			connectionId: activeId,
			Bucket: currentBucket,
			Region: currentRegion,
			Key: selectedFile.Key,
			Sign: withSignature,
			Expires: withSignature ? getExpireSeconds() : void 0,
			// @ts-ignore
			UseAccelerate: selectedDomain === DomainNameMap.ACCELERATE,
			Method: "GET",
			Domain: [DomainNameMap.REST, DomainNameMap.ACCELERATE].includes(selectedDomain) ? void 0 : selectedDomain || void 0
		});

		setLoading(false);
		if (res.success) {
			setGeneratedUrl(res.result.Url);
			return res.result.Url;
		} else {
			notification.error({
				title: "提示",
				description: res.message || "生成URL失败"
			});

			return "";
		}
	};

	const generateUrlAndCopy = () => {
		generateUrl().then(url => {
			if (url) {
				utils.copyToClipboard(url).then(() => {
					notification.success({
						title: "提示",
						description: "已复制到剪贴板"
					});
				});
			}
		});
	};

	// 复制URL
	const copyUrl = () => {
		utils.copyToClipboard(generatedUrl).then(() => {
			notification.success({
				title: "提示",
				description: "已复制到剪贴板"
			});
		});
	};

	// 格式化文件大小
	const formatSize = (bytes: string) => {
		const size = parseInt(bytes, 10);
		if (size < 1024) return size + " B";
		if (size < 1024 * 1024) return (size / 1024).toFixed(2) + " KB";
		return (size / (1024 * 1024)).toFixed(2) + " MB";
	};

	// 格式化存储类型
	const formatStorageClass = (cls: string) => {
		const map: Record<string, string> = {
			STANDARD: "标准存储",
			STANDARD_IA: "低频存储",
			ARCHIVE: "归档存储",
			DEEP_ARCHIVE: "深度归档存储"
		};
		return map[cls] || cls;
	};

	// 从路径提取文件夹名
	const getFolderName = (folderPrefix: string) => {
		const parts = folderPrefix.split("/").filter(Boolean);
		return parts[parts.length - 1] || folderPrefix;
	};

	// 从完整路径提取文件名
	const getFileName = (key: string) => {
		const parts = key.split("/");
		return parts[parts.length - 1] || key;
	};

	const handleDomainChange = (value: string) => {
		// @ts-ignore
		setSelectedDomain(value);
		userStorage.setItem(getSelectedDomainStorageKey(), value);
	};

	const cosBrowseContent = activeId ? (
		<>
			{/* 面包屑导航 */}
			<Breadcrumb style={{ marginBottom: 16 }}>
				<Breadcrumb.Item>
					<span
						style={{ cursor: currentBucket ? 'pointer' : 'default' }}
						onClick={() => currentBucket ? navigateTo(-1) : void 0}
					>
						<HomeOutlined /> 存储桶
					</span>
				</Breadcrumb.Item>
				{currentBucket && (
					<Breadcrumb.Item>
						<span
							style={{ cursor: prefix === '' ? 'default' : 'pointer' }}
							onClick={() => getBreadcrumbPaths().length ? navigateTo(-2) : void 0}
						>
							{currentBucket}
						</span>
					</Breadcrumb.Item>
				)}
				{getBreadcrumbPaths().map((path, index) => (
					<Breadcrumb.Item key={index}>
						<span
							style={{ cursor: index === getBreadcrumbPaths().length - 1 ? 'default' : 'pointer' }}
							onClick={() => index === getBreadcrumbPaths().length - 1 ? void 0 : navigateTo(index)}
						>
							<FolderOutlined /> {path}
						</span>
					</Breadcrumb.Item>
				))}
			</Breadcrumb>

			{/* 操作按钮 */}
			<div className="cos-actions">
				{currentBucket && (
					<Button type="primary" onClick={openUploadModal} disabled={loading}>
						上传文件
					</Button>
				)}
				{currentBucket && (
					<Button type="primary" disabled={loading} onClick={() => setStaticSiteOpen(true)}>
						上传静态网站
					</Button>
				)}
				{currentBucket && (
					<Button type="primary" onClick={openCreateFolderModal} disabled={loading}>
						新建文件夹
					</Button>
				)}
				{currentBucket && (
					<Button
						type={"primary"}
						danger={deleteLocked}
						icon={deleteLocked ? <LockOutlined/> : <UnlockOutlined/>}
						onClick={() => {
							if (!activeId) return;
							userStorage.setItem(deleteLockedStorageKey(activeId), String(!deleteLocked));
							setDeleteLocked(!deleteLocked);
						}}
					>
						{deleteLocked ? "解锁删除" : "锁住删除"}
					</Button>
				)}
				<div className="flex-1"></div>
				<div style={{display: "flex", alignItems: "center", gap: "10px"}}>
					{currentBucket && (
						<div style={{display: "flex", alignItems: "center"}}>
							<Typography.Text style={{marginRight: 8}}>名称：</Typography.Text>
							<Input value={searchKeyword} placeholder="模糊搜索" allowClear style={{width: 150}}
										 onKeyDown={e => e.keyCode === 13 && refreshList()}
										 onChange={e => setSearchKeyword(e.target.value)}/>
						</div>
					)}
					<Button type="primary" onClick={refreshList} disabled={loading}>
						刷新
					</Button>
				</div>
			</div>

			{loading && <Spin style={{ display: 'block', margin: '20px auto' }} />}

			{/* 存储桶列表 */}
			{!currentBucket && (
				<div className="file-list flex-1">
					{buckets.length === 0 && !loading && <p className="empty">暂无存储桶</p>}
					{buckets.map((bucket, index) => (
						<div
							key={bucket.Name}
							className="file-item folder-item"
							style={{height: ITEM_HEIGHT, display: "flex", alignItems: "center", marginTop: index > 0 ? ITEM_GAP : 0}}
							onClick={() => selectBucket(bucket)}
						>
							<div className="file-info">
								<span className="file-name">📁 {bucket.Name}</span>
								<span className="file-meta">{bucket.Location}</span>
							</div>
						</div>
					))}
				</div>
			)}

			{/* 文件和文件夹列表 - 使用虚拟滚动 */}
			{currentBucket && (
				<VirtualFileList
					folders={folders}
					files={files}
					loading={loading}
					loadingMore={loadingMore}
					hasMore={hasMore}
					onLoadMore={loadMore}
					onEnterFolder={enterFolder}
					onOpenUrlModal={openUrlModal}
					onDelete={handleDelete}
					deleteLocked={deleteLocked}
					getFolderName={getFolderName}
					getFileName={getFileName}
					formatSize={formatSize}
				/>
			)}
		</>
	) : (
		<Typography.Text type="secondary">请选择或新建 COS 连接</Typography.Text>
	);

	return (
		<div className="redis-page">
			{uploadConfirmContext}
			<Flex gap={12} className="redis-page-body">
				<Card
					title="连接"
					extra={<Button type="text" title="刷新连接" icon={<ReloadOutlined />} onClick={() => void refreshConnections()} />}
					size="small"
					className="redis-panel-card redis-conn-card"
					styles={{body: {display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden"}}}
				>
					<Button type="dashed" block icon={<PlusOutlined />} onClick={() => openConnModal()} style={{marginBottom: 8}}>
						新建连接
					</Button>
					<div className="redis-panel-scroll">
						<List
							size="small"
							split={false}
							dataSource={connections}
							renderItem={(item) => (
								<List.Item
									className="redis-conn-item"
									style={{
										cursor: "pointer",
										background: item.id === activeId ? "rgba(22,119,255,0.15)" : undefined,
										borderRadius: 6,
										padding: "8px"
									}}
									onClick={() => setActiveId(item.id)}
								>
									<div className="redis-conn-item-body">
										<div className="redis-conn-item-head">
											<Typography.Text strong ellipsis className="redis-conn-item-name">{sharedName(item)}</Typography.Text>
											<Space size={0} onClick={(e) => e.stopPropagation()}>
												{share.canShare(item) && <Button type="text" size="small" icon={<ShareAltOutlined />}
													title={share.label(item)} onClick={() => share.open(item)} />}
												{!share.received(item) && <>
													<Button type="text" size="small" icon={<EditOutlined />} onClick={() => openConnModal(item)} />
													<Popconfirm title="删除连接?" onConfirm={() => removeConnection(item.id)}>
														<Button type="text" size="small" danger icon={<DeleteOutlined />} />
													</Popconfirm>
												</>}
											</Space>
										</div>
										<Typography.Text type="secondary" className="redis-conn-item-addr">
											更新于 {new Date(item.updateAt * 1000).toLocaleString()}
										</Typography.Text>
									</div>
								</List.Item>
							)}
						/>
					</div>
				</Card>

				<Card
					title={activeId ? connections.find(c => c.id === activeId)?.name ?? "COS" : "COS"}
					size="small"
					className="redis-panel-card"
					style={{flex: 1, minWidth: 0}}
					styles={{body: {display: "flex", flexDirection: "column", minHeight: 0, overflow: "auto"}}}
				>
					{cosBrowseContent}
				</Card>
			</Flex>


			<Modal
				title={editingConn ? "编辑连接" : "新建连接"}
				open={connModalOpen}
				onCancel={() => setConnModalOpen(false)}
				footer={[
					<Button key="cancel" onClick={() => setConnModalOpen(false)}>取消</Button>,
					<Button key="ok" type="primary" onClick={() => void saveConnection()}>保存</Button>
				]}
			>
				<Form form={connForm} layout="vertical">
					<Form.Item name="name" label="名称" rules={[{required: true}]}><Input /></Form.Item>
					<Form.Item
						name="secretId"
						label="SecretId"
						rules={editingConn ? [] : [{required: true, message: "请填写 SecretId"}]}
						extra={editingConn ? "留空则不修改" : undefined}
					>
						<Input />
					</Form.Item>
					<Form.Item
						name="secretKey"
						label="SecretKey"
						rules={editingConn ? [] : [{required: true, message: "请填写 SecretKey"}]}
						extra={editingConn ? "留空则不修改" : undefined}
					>
						<Input.Password />
					</Form.Item>
					<Form.Item
						name="customDomainJson"
						label="自定义域名 (JSON)"
						extra='按桶配置，如 {"bucket-1250000000": [{"name": "cdn.example.com", "type": "REST"}]}'
					>
						<Input.TextArea rows={6} />
					</Form.Item>
				</Form>
			</Modal>

			{/* 弹窗 */}
			<Modal
				title="文件详情"
				centered
				open={modalVisible}
				onCancel={closeModal}
				footer={null}
				width={560}
			>
				{selectedFile && (
					<>
						<Descriptions column={1} size="small" bordered style={{marginBottom: 16}}>
							<Descriptions.Item label="文件名">{getFileName(selectedFile.Key)}</Descriptions.Item>
							<Descriptions.Item label="文件大小">{formatSize(selectedFile.Size)}</Descriptions.Item>
							<Descriptions.Item
								label="存储类型">{formatStorageClass(selectedFile.StorageClass) || "-"}</Descriptions.Item>
							<Descriptions.Item
								label="修改时间">{new Date(selectedFile.LastModified).toLocaleString()}</Descriptions.Item>
							<Descriptions.Item label="ETag">
								<code>{selectedFile.ETag.replace(/"/g, "")}</code>
							</Descriptions.Item>
						</Descriptions>

						<div style={{marginBottom: 16}}>
							<Typography.Text style={{display: "block", marginBottom: 8}}>自定义域名</Typography.Text>
							<Select
								value={selectedDomain}
								onChange={handleDomainChange}
								style={{width: "100%"}}
								options={[
									...defaultDomains.map(d => ({value: d.Name, label: d.Name})),
									...domains.map(d => ({value: d.Name, label: d.Name}))
								]}
							/>
						</div>

						<div style={{marginBottom: 16}}>
							<Checkbox
								checked={withSignature}
								onChange={(e) => setWithSignature(e.target.checked)}
							>
								带签名访问
							</Checkbox>
						</div>

						{withSignature && (
							<div style={{marginBottom: 16, display: "flex", alignItems: "center"}}>
								<Typography.Text style={{marginRight: 8}}>有效期</Typography.Text>
								<Space>
									<InputNumber
										value={expireValue}
										onChange={(v) => setExpireValue(v || 1)}
										min={1}
										style={{width: 100}}
									/>
									<Select
										value={expireUnit}
										onChange={(v) => setExpireUnit(v)}
										style={{width: 100}}
										options={[
											{value: "minutes", label: "分钟"},
											{value: "hours", label: "小时"},
											{value: "days", label: "天"}
										]}
									/>
								</Space>
							</div>
						)}

						<div style={{display: "flex", gap: "8px"}}>
							<Button type="primary" block onClick={generateUrl} loading={loading}>
								生成URL
							</Button>
							<Button type="primary" block onClick={generateUrlAndCopy} loading={loading}>
								生成URL并复制
							</Button>
						</div>

						{generatedUrl && (
							<div style={{marginTop: 16, display: "flex", alignItems: "flex-start"}}>
								<Input.TextArea
									value={generatedUrl}
									autoSize={{minRows: 1, maxRows: 4}}
									readOnly
								/>
								<Button color="primary" variant="solid" onClick={copyUrl} style={{marginLeft: "8px"}}>
									复制
								</Button>
							</div>
						)}
					</>
				)}
			</Modal>

			{/* 上传弹窗 */}
			<Modal
				title="上传文件"
				open={uploadModalVisible}
				onCancel={() => {if (!uploading) closeUploadModal();}}
				width={640}
				centered
				styles={{
					body: {
						maxHeight: "calc(95vh - 110px)",
						overflow: "hidden",
						display: "flex",
						flexDirection: "column"
					}
				}}
				mask={{enabled: true, closable: false}}
				footer={[
					<Button key="close" onClick={closeUploadModal} disabled={uploading}>
						关闭
					</Button>,
					<Button
						key="upload"
						type="primary"
						onClick={() => void doUpload()}
						loading={uploading}
						disabled={uploadFiles.filter(f => f.status === "pending").length === 0}
					>
						{getUploadButtonText()}
					</Button>,
					...(uploadAttempted ? [
						<Button key="download" onClick={downloadUploadResults}>
							下载结果
						</Button>
					] : [])
				]}
			>
				{/* 拖拽区域 */}
				<div
					className="upload-drop-zone"
					onDrop={handleDrop}
					onDragOver={(e) => e.preventDefault()}
					onClick={() => fileInputRef.current?.click()}
					style={{
						border: "2px dashed #d9d9d9",
						borderRadius: 8,
						padding: "32px",
						textAlign: "center",
						cursor: "pointer",
						marginBottom: 16,
						transition: "border-color 0.3s",
						flexShrink: 0
					}}
				>
					<input
						type="file"
						ref={fileInputRef}
						multiple
						onChange={handleFileSelect}
						style={{display: "none"}}
					/>
					<p style={{color: "#666", marginBottom: 8}}>点击或拖拽文件到此区域上传</p>
					<p style={{color: "#999", fontSize: 12}}>支持多文件上传</p>
				</div>

				{/* URL配置 */}
				<div style={{marginBottom: 16, padding: 12, background: "#1f1f1f", borderRadius: 8, flexShrink: 0}}>
					<div style={{marginBottom: 12, display: "flex", alignItems: "center", gap: 8}}>
						<Typography.Text style={{display: "block", fontWeight: 500, flexShrink: 0}}>自定义域名</Typography.Text>
						<Select
							disabled={uploading}
							value={uploadSelectedDomain}
							onChange={(value) => {
								uploadDefaults.editDomain();
								setUploadSelectedDomain(value);
								userStorage.setItem(getSelectedDomainStorageKey(), value);
							}}
							style={{width: "100%"}}
							options={[
								...defaultDomains.map(d => ({value: d.Name, label: d.Name})),
								...uploadDomains.map(d => ({value: d.Name, label: d.Name}))
							]}
						/>
						{uploadFiles.filter(f => f.status === "success" && f.Key).length > 0 && (
							<div style={{flexShrink: 0}}>
								<Button
									onClick={regenerateUrls}
									loading={uploading}
									disabled={uploading}
								>
									重新生成URL
								</Button>
							</div>
						)}
					</div>

					<div style={{marginBottom: 12}}>
						<Checkbox
							disabled={uploading}
							checked={uploadWithSignature}
							onChange={(e) => setUploadWithSignature(e.target.checked)}
						>
							带签名访问
						</Checkbox>
					</div>

					{uploadWithSignature && (
						<div style={{display: "flex", alignItems: "center"}}>
							<Typography.Text style={{marginRight: 8}}>有效期</Typography.Text>
							<Space>
								<InputNumber
									disabled={uploading}
									value={uploadExpireValue}
									onChange={(v) => setUploadExpireValue(v || 1)}
									min={1}
									style={{width: 100}}
								/>
								<Select
									disabled={uploading}
									value={uploadExpireUnit}
									onChange={(v) => setUploadExpireUnit(v)}
									style={{width: 100}}
									options={[
										{value: "minutes", label: "分钟"},
										{value: "hours", label: "小时"},
										{value: "days", label: "天"}
									]}
								/>
							</Space>
						</div>
					)}
				</div>

				{/*  */}
				<div style={{
					marginBottom: 16,
					padding: 12,
					background: "#1f1f1f",
					borderRadius: 8,
					flexShrink: 0,
					display: "flex",
					alignItems: "center"
				}}>
					<div style={{display: "flex", flexDirection: "column", gap: 10, width: "100%"}}>
					<Checkbox checked={randomName} disabled={uploading} onChange={(event) => setRandomName(event.target.checked)}>随机命名</Checkbox>
					<div style={{display: "flex", alignItems: "center"}}>
					<Typography.Text style={{marginRight: 8, flexShrink: 0}}>随机命名前缀：</Typography.Text>
					<Input value={renamePrefix} placeholder="文件上传后会随机命名，命名前缀可方便于文件搜索"
								 disabled={!randomName || uploading}
								 onChange={(e) => setRenamePrefix(e.target.value)}/>
					</div>
					{!randomName && <Typography.Text type="secondary">使用原文件名；转换图片格式时同步修改扩展名。遇到同名文件时会询问是否覆盖。</Typography.Text>}
					</div>
				</div>

				<div style={{
					marginBottom: 16,
					padding: 12,
					background: "#1f1f1f",
					borderRadius: 8,
					flexShrink: 0
				}}>
					<div style={{display: "flex", alignItems: "center", gap: 8, marginBottom: globalConvert.format === "none" || globalConvert.format === "png" ? 0 : 12}}>
						<Typography.Text style={{flexShrink: 0}}>统一转换格式</Typography.Text>
						<Select
							disabled={uploading}
							value={globalConvert.format}
							style={{flex: 1}}
							options={CONVERT_FORMAT_OPTIONS}
							onChange={(format) => persistGlobalConvert({...globalConvert, format}, true)}
						/>
					</div>
					{globalConvert.format === "jpeg" && (
						<div style={{display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap"}}>
							<Typography.Text>质量</Typography.Text>
							<InputNumber
								min={1}
								max={100}
								disabled={uploading}
								value={globalConvert.jpegQuality}
								onChange={(v) => persistGlobalConvert({...globalConvert, jpegQuality: v || 100}, false)}
							/>
							<Typography.Text>透明底色</Typography.Text>
							<ColorPicker
								disabledAlpha
								disabled={uploading}
								value={globalConvert.matteColor}
								onChange={(c) => persistGlobalConvert({...globalConvert, matteColor: matteHexFromPicker(c.toHexString())}, false)}
							/>
						</div>
					)}
					{globalConvert.format === "webp" && (
						<div style={{display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap"}}>
							<Checkbox
								disabled={uploading}
								checked={globalConvert.webpLossless}
								onChange={(e) => persistGlobalConvert({...globalConvert, webpLossless: e.target.checked}, true)}
							>
								无损
							</Checkbox>
							{!globalConvert.webpLossless && (
								<>
									<Typography.Text>质量</Typography.Text>
									<InputNumber
										min={1}
										max={100}
										disabled={uploading}
										value={globalConvert.webpQuality}
										onChange={(v) => persistGlobalConvert({...globalConvert, webpQuality: v || 100}, false)}
									/>
								</>
							)}
						</div>
					)}
				</div>

				{/* 文件列表 */}
				{uploadFiles.length > 0 && (
					<div style={{display: "flex", flexDirection: "column", gap: 8, overflowY: "auto", flex: 1, minHeight: 0}}>
						{uploadFiles.map((item) => (
							<div
								key={item.id}
								style={{
									display: "flex",
									alignItems: "flex-start",
									padding: "12px",
									background: "#1f1f1f",
									borderRadius: 8,
									gap: 12
								}}
							>
								{/* 缩略图 */}
								{item.preview ? (
									<div
										style={{position: "relative", flexShrink: 0, cursor: "pointer"}}
										onClick={() => {
											if (item.mediaType === "video") {
												setPreviewVideo(item.preview);
											} else {
												setPreviewImage(item.preview);
											}
										}}
									>
										{item.mediaType === "video" ? (
											<>
												<video
													src={item.preview}
													controls={false}
													disablePictureInPicture
													disableRemotePlayback
													controlsList="nodownload nofullscreen noremoteplayback"
													x-webkit-airplay="deny"
													style={{
														width: 48,
														height: 48,
														objectFit: "cover",
														borderRadius: 4
													}}
												/>
												<div style={{
													width: 48,
													height: 48,
													position: "absolute",
													top: "0",
													left: "0",
													pointerEvents: "none"
												}}>
													<PlayCircleOutlined style={{
														position: "absolute",
														top: "50%",
														left: "50%",
														transform: "translate(-50%, -50%)",
														fontSize: 20,
														color: "rgba(255,255,255,0.9)",
														pointerEvents: "none"
													}}/>
												</div>
											</>
										) : (
											<img
												loading="lazy"
												draggable={false}
												src={item.preview}
												alt={item.file.name}
												style={{
													width: 48,
													height: 48,
													objectFit: "cover",
													borderRadius: 4
												}}
											/>
										)}
									</div>
								) : (
									<div style={{
										width: 48,
										height: 48,
										display: "flex",
										alignItems: "center",
										justifyContent: "center",
										background: "#303030",
										borderRadius: 4,
										flexShrink: 0
									}}>
										<FileOutlined style={{fontSize: 24, color: "#999"}}/>
									</div>
								)}

								{/* 文件信息 */}
								<div style={{flex: 1, minWidth: 0}}>
									<div style={{display: "flex", alignItems: "center", gap: 8}}>
										<span style={{
											overflow: "hidden",
											textOverflow: "ellipsis",
											whiteSpace: "nowrap",
											maxWidth: 200
										}}>
											{item.file.name}
										</span>
										{item.status === "success" && (
											<Tag color="success">上传成功</Tag>
										)}
										{item.status === "error" && (
											<Tag color="error">上传失败</Tag>
										)}
										{item.status === "uploading" && (
											<Tag color="processing">上传中</Tag>
										)}
									</div>

									<div style={{marginTop: 4}}>
										<div style={{color: "#999"}}>
											{item.dimensions && <span>{item.dimensions} | </span>}
											{formatFileSize(item.file.size)}
										</div>
										{isConvertibleImageFile(item.file) && (
											item.status === "pending" && !uploading ? (
												<div style={{display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 8}}>
													<Select
														size="small"
														value={item.convert.format}
														options={CONVERT_FORMAT_OPTIONS}
														style={{minWidth: 100}}
														onChange={(format) => patchFileConvert(item.id, {format})}
													/>
													{item.convert.format === "jpeg" && (
														<>
															<Typography.Text>质量</Typography.Text>
															<InputNumber
																size="small"
																min={1}
																max={100}
																value={item.convert.jpegQuality}
																onChange={(v) => patchFileConvert(item.id, {jpegQuality: v || 100})}
															/>
															<Typography.Text>透明底色</Typography.Text>
															<ColorPicker
																size="small"
																disabledAlpha
																value={item.convert.matteColor}
																onChange={(c) => patchFileConvert(item.id, {matteColor: matteHexFromPicker(c.toHexString())})}
															/>
														</>
													)}
													{item.convert.format === "webp" && (
														<>
															<Checkbox
																checked={item.convert.webpLossless}
																onChange={(e) => patchFileConvert(item.id, {webpLossless: e.target.checked})}
															>
																无损
															</Checkbox>
															{!item.convert.webpLossless && (
																<>
																	<Typography.Text>质量</Typography.Text>
																	<InputNumber
																		size="small"
																		min={1}
																		max={100}
																		value={item.convert.webpQuality}
																		onChange={(v) => patchFileConvert(item.id, {webpQuality: v || 100})}
																	/>
																</>
															)}
														</>
													)}
													{item.convertCustomized && (
														<>
															<Tag>已单独设置</Tag>
															<Button
																type="link"
																size="small"
																onClick={() => resetFileConvert(item.id)}
																style={{padding: 0}}
															>
																恢复跟随全局
															</Button>
														</>
													)}
													{item.convert.format !== "none" && !fileMatchesConvertFormat(item.file, item.convert.format) && (
													<Button
														size="small"
														icon={<EyeOutlined/>}
														loading={convertPreviewingId === item.id}
														onClick={() => void previewConvertedFile(item)}
													>
														{browserParsing() && !tencentCos.canPreviewLocally(item.file, item.convert) ? "服务端预览" : "预览转换"}
													</Button>
													)}
												</div>
											) : (
												item.convert.format === "none" ? null : (
													<div style={{color: "#999", fontSize: 12, marginTop: 4}}>
														{`→ ${item.convert.format.toUpperCase()}`}
													</div>
												)
											)
										)}
										{item.status === "uploading" && (
											<Progress percent={item.progress} size="small"/>
										)}
										{item.status === "success" && item.url && (
											<div style={{
												display: "flex",
												alignItems: "center",
												gap: 8,
												marginTop: 4
											}}>
												<span style={{
													color: "#1890ff",
													fontSize: 12,
													overflow: "hidden",
													textOverflow: "ellipsis",
													whiteSpace: "nowrap",
													maxWidth: 300,
													display: "inline-block"
												}}>
													{item.url}
												</span>
												<Button
													size="small"
													type="link"
													onClick={() => copyUploadUrl(item.url!)}
													style={{padding: 0}}
												>
													复制
												</Button>
											</div>
										)}
										{item.status === "error" && item.errorMsg && (
											<div style={{color: "#ff4d4f", fontSize: 12}}>
												{item.errorMsg}
											</div>
										)}
									</div>
								</div>

								{/* 操作按钮 */}
								{item.status === "pending" && !uploading && (
									<Button
										type="text"
										danger
										icon={<DeleteOutlined/>}
										onClick={() => removeFile(item.id)}
									/>
								)}
							</div>
						))}
					</div>
				)}
			</Modal>

			<StaticSiteUploadModal open={staticSiteOpen} onClose={() => setStaticSiteOpen(false)} connectionId={activeId}
				bucket={currentBucket} region={currentRegion} initialPrefix={prefix}
				onUploaded={() => loadFiles(activeId, currentBucket, currentRegion, prefix, true, undefined, searchKeyword)}/>

			{/* 图片预览弹窗 */}
			<Modal
				open={!!previewImage}
				closable={false}
				onCancel={() => setPreviewImage(null)}
				footer={null}
				centered
				width="auto"
				style={{maxWidth: "90vw", maxHeight: "90vh"}}
				styles={{body: {padding: 0}}}
			>
				<img
					draggable={false}
					src={previewImage || ""}
					alt="预览"
					style={{maxWidth: "90vw", maxHeight: "85vh", display: "block"}}
				/>
			</Modal>

			{/* 转换对照预览 */}
			<Modal
				open={!!convertPreviewUrl}
				closable={false}
				onCancel={closeConvertPreview}
				footer={null}
				centered
				width="auto"
				styles={{
					container: {
						padding: 12,
						maxWidth: "100vw",
						maxHeight: "100vh",
						boxSizing: "border-box"
					},
					body: {
						padding: 0,
						overflow: "hidden"
					}
				}}
			>
				<div style={{
					display: "flex",
					gap: 12,
					alignItems: "flex-start",
					maxWidth: "calc(100vw - 24px)",
					maxHeight: "calc(100vh - 24px)"
				}}>
					<div style={{display: "flex", flexDirection: "column", alignItems: "center", minWidth: 0, flex: "0 1 auto"}}>
						<Typography.Text style={{marginBottom: 8, flexShrink: 0}}>原图</Typography.Text>
						{convertPreviewOriginal ? (
							<img
								draggable={false}
								src={convertPreviewOriginal}
								alt="原图"
								style={{
									display: "block",
									width: "auto",
									height: "auto",
									maxWidth: "calc(50vw - 18px)",
									maxHeight: "calc(100vh - 56px)",
									objectFit: "contain"
								}}
							/>
						) : (
							<div style={{color: "#999", padding: 24}}>无原图预览</div>
						)}
					</div>
					<div style={{display: "flex", flexDirection: "column", alignItems: "center", minWidth: 0, flex: "0 1 auto"}}>
						<Typography.Text style={{marginBottom: 8, flexShrink: 0}}>转换预览</Typography.Text>
						<img
							draggable={false}
							src={convertPreviewUrl || ""}
							alt="转换预览"
							style={{
								display: "block",
								width: "auto",
								height: "auto",
								maxWidth: "calc(50vw - 18px)",
								maxHeight: "calc(100vh - 56px)",
								objectFit: "contain"
							}}
						/>
					</div>
				</div>
			</Modal>

			{/* 视频预览弹窗 */}
			<Modal
				open={!!previewVideo}
				closable={false}
				onCancel={() => setPreviewVideo(null)}
				footer={null}
				centered
				width="auto"
				style={{maxWidth: "90vw", maxHeight: "90vh"}}
				styles={{body: {padding: 0}}}
			>
				<video
					src={previewVideo || ""}
					controls
					autoPlay
					disablePictureInPicture
					disableRemotePlayback
					controlsList="nodownload nofullscreen noremoteplayback"
					x-webkit-airplay="deny"
					style={{maxWidth: "90vw", maxHeight: "85vh", display: "block"}}
				/>
			</Modal>

			{/* 创建文件夹弹窗 */}
			<Modal
				title="新建文件夹"
				open={createFolderModalVisible}
				onCancel={closeCreateFolderModal}
				onOk={() => void handleCreateFolder()}
				confirmLoading={createFolderLoading}
				okText="创建"
				cancelText="取消"
				centered
			>
				<div style={{marginBottom: 8}}>
					<Typography.Text style={{display: "block", marginBottom: 8}}>文件夹名称</Typography.Text>
					<Input
						value={createFolderName}
						onChange={e => setCreateFolderName(e.target.value)}
						placeholder="请输入文件夹名称"
						onKeyDown={e => e.keyCode === 13 && void handleCreateFolder()}
						autoFocus
					/>
				</div>
				{prefix && (
					<div style={{color: "#666", fontSize: 12}}>
						将在 <code style={{background: "#303030", padding: "2px 6px", borderRadius: 4}}>{prefix}</code> 下创建
					</div>
				)}
			</Modal>
		</div>
	);
}

// 虚拟滚动文件列表组件
interface VirtualFileListProps {
	folders: TencentCos.CommonPrefixes[];
	files: TencentCos.CosObject[];
	loading: boolean;
	loadingMore: boolean;
	hasMore: boolean;
	onLoadMore: () => void;
	onEnterFolder: (prefix: string) => void;
	onOpenUrlModal: (file: TencentCos.CosObject) => void;
	onDelete: (key: string) => void;
	deleteLocked: boolean;
	getFolderName: (prefix: string) => string;
	getFileName: (key: string) => string;
	formatSize: (size: string) => string;
}

function VirtualFileList({
													 folders,
													 files,
													 loading,
													 loadingMore,
													 hasMore,
													 onLoadMore,
													 onEnterFolder,
													 onOpenUrlModal,
													 onDelete,
													 deleteLocked,
													 getFolderName,
													 getFileName,
													 formatSize
												 }: VirtualFileListProps) {
	const parentRef = useRef<HTMLDivElement>(null);

	// 合并文件夹和文件为统一列表
	const items = useMemo(() => {
		const list: Array<{ type: "folder"; data: TencentCos.CommonPrefixes } | {
			type: "file";
			data: TencentCos.CosObject
		}> = [
			...folders.map(f => ({type: "folder" as const, data: f})),
			...files.map(f => ({type: "file" as const, data: f}))
		];
		return list;
	}, [folders, files]);

	// 虚拟滚动
	const rowVirtualizer = useVirtualizer({
		count: items.length,
		getScrollElement: () => parentRef.current,
		estimateSize: () => ITEM_HEIGHT + ITEM_GAP,
		overscan: 10
	});

	// 检测滚动到底部
	const handleScroll = useCallback(() => {
		if (!parentRef.current || loading || loadingMore || !hasMore) return;

		const {scrollTop, scrollHeight, clientHeight} = parentRef.current;
		if (scrollHeight - scrollTop - clientHeight < 200) {
			onLoadMore();
		}
	}, [loading, loadingMore, hasMore, onLoadMore]);

	useEffect(() => {
		const el = parentRef.current;
		if (el) {
			el.addEventListener("scroll", handleScroll);
			return () => el.removeEventListener("scroll", handleScroll);
		}
	}, [handleScroll]);

	if (items.length === 0 && !loading) {
		return (
			<div className="file-list flex-1">
				<p className="empty">暂无文件</p>
			</div>
		);
	}

	return (
		<div
			ref={parentRef}
			className="file-list flex-1"
			style={{
				overflow: "auto",
				position: "relative"
			}}
		>
			{/* 虚拟滚动容器 */}
			<div
				style={{
					height: `${rowVirtualizer.getTotalSize()}px`,
					width: "100%",
					position: "relative"
				}}
			>
				{rowVirtualizer.getVirtualItems().map(virtualRow => {
					const item = items[virtualRow.index];
					return (
						<div
							key={virtualRow.key}
							style={{
								position: "absolute",
								top: 0,
								left: 0,
								width: "100%",
								height: `${virtualRow.size}px`,
								transform: `translateY(${virtualRow.start}px)`,
								paddingBottom: ITEM_GAP
							}}
						>
							{item.type === "folder" ? (
								<div
									className="file-item folder-item"
									onClick={() => onEnterFolder(item.data.Prefix)}
									style={{height: ITEM_HEIGHT, display: "flex", alignItems: "center"}}
								>
									<div className="file-info">
										<span className="file-name">📁 {getFolderName(item.data.Prefix)}</span>
									</div>
								</div>
							) : (
								<div
									className="file-item"
									style={{height: ITEM_HEIGHT, display: "flex", alignItems: "center"}}
								>
									<div className="file-info">
										<span className="file-name">📄 {getFileName(item.data.Key)}</span>
										<span className="file-meta">
                      {formatSize(item.data.Size)} | {new Date(item.data.LastModified).toLocaleString()}
                    </span>
									</div>
									<div className="file-actions">
										<Button type="primary" onClick={() => onOpenUrlModal(item.data)}>详情</Button>
										{!deleteLocked && Number.parseInt(item.data.Size) > 0 && (<Popconfirm
											title="确认删除"
											placement="topRight"
											description={`删除操作不能恢复，确定删除 ${getFileName(item.data.Key)} ？`}
											onConfirm={() => onDelete(item.data.Key)}
											okText="确定"
											cancelText="取消"
										>
											<Button type="primary" danger={true}>
												删除
											</Button>
										</Popconfirm>)}
									</div>
								</div>
							)}
						</div>
					);
				})}
			</div>

			{/* 加载更多指示器 */}
			{loadingMore && (
				<div style={{textAlign: "center", padding: "16px"}}>
					<Spin/>
				</div>
			)}

			{/* 没有更多数据 */}
			{!hasMore && items.length > 0 && !loading && (
				<div style={{textAlign: "center", padding: "16px", color: "#999"}}>
					已加载全部 {items.length} 项
				</div>
			)}
		</div>
	);
}
