import {useState, useRef, useEffect, useCallback} from "react";
import {Link} from "react-router-dom";
import {tencentCos} from "../http";

interface BucketItem {
	Name: string;
	Location: string;
	CreationDate: string;
}

interface FileItem {
	Key: string;
	LastModified: string;
	Size: string;
	StorageClass: string;
	ETag: string;
}

interface FolderItem {
	Prefix: string;
}

interface FileDetail {
	size: string;
	contentType: string;
	lastModified: string;
	etag: string;
	storageClass: string;
}

interface DomainRule {
	Name: string;
	Status: string;
	Type: string;
}

export default function TencentCosPage() {
	// 存储桶相关
	const [buckets, setBuckets] = useState<BucketItem[]>([]);
	const [currentBucket, setCurrentBucket] = useState<string>("");
	const [currentRegion, setCurrentRegion] = useState<string>("");

	// 路径相关
	const [prefix, setPrefix] = useState<string>(""); // 当前文件夹路径
	const [folders, setFolders] = useState<FolderItem[]>([]);
	const [files, setFiles] = useState<FileItem[]>([]);

	// UI 状态
	const [loading, setLoading] = useState(false);
	const [message, setMessage] = useState("");
	const [error, setError] = useState("");
	const fileInputRef = useRef<HTMLInputElement>(null);

	// 弹窗相关
	const [modalVisible, setModalVisible] = useState(false);
	const [selectedFile, setSelectedFile] = useState<FileItem | null>(null);
	const [fileDetail, setFileDetail] = useState<FileDetail | null>(null);
	const [domains, setDomains] = useState<DomainRule[]>([]);
	const [selectedDomain, setSelectedDomain] = useState("");
	const [withSignature, setWithSignature] = useState(false);
	const [expireValue, setExpireValue] = useState(30);
	const [expireUnit, setExpireUnit] = useState<"minutes" | "hours" | "days">("minutes");
	const [generatedUrl, setGeneratedUrl] = useState("");
	const urlInputRef = useRef<HTMLInputElement>(null);

	// 获取存储桶列表
	const loadBuckets = useCallback(async () => {
		setLoading(true);
		setError("");
		try {
			const res = await tencentCos.getService();
			setBuckets(res.result.Buckets || []);
		} catch {
			setError("获取存储桶列表失败");
		} finally {
			setLoading(false);
		}
	}, []);

	// 初始化加载存储桶列表
	useEffect(() => {
		loadBuckets();
	}, [loadBuckets]);

	// 选择存储桶
	const selectBucket = (bucket: BucketItem) => {
		setCurrentBucket(bucket.Name);
		setCurrentRegion(bucket.Location);
		setPrefix("");
		setFolders([]);
		setFiles([]);
		loadFiles(bucket.Name, bucket.Location, "");
	};

	// 加载文件列表
	const loadFiles = async (bucket: string, region: string, prefixPath: string) => {
		setLoading(true);
		setError("");
		setFolders([]);
		setFiles([]);

		try {
			const res = await tencentCos.fileList({
				bucket,
				region,
				prefix: prefixPath,
				delimiter: "/"
			});

			setFolders(res.result.CommonPrefixes || []);
			setFiles(res.result.Contents || []);
		} catch {
			setError("获取文件列表失败");
		} finally {
			setLoading(false);
		}
	};

	const refreshList = () => {
		if (currentBucket) {
			loadFiles(currentBucket, currentRegion, prefix);
		} else {
			setCurrentBucket("");
			setCurrentRegion("");
			setPrefix("");
			setFolders([]);
			setFiles([]);
			setBuckets([]);
			loadBuckets();
		}
	};

	// 进入文件夹
	const enterFolder = (folderPrefix: string) => {
		setPrefix(folderPrefix);
		loadFiles(currentBucket, currentRegion, folderPrefix);
	};

	// 面包屑导航 - 返回指定层级
	const navigateTo = (index: number) => {
		// 返回桶列表
		if (index === -1) {
			setCurrentBucket("");
			setCurrentRegion("");
			setPrefix("");
			setFolders([]);
			setFiles([]);
		} else {
			const parts = prefix.split("/").filter(Boolean);
			let newPrefix = index === -2 ? "" : parts.slice(0, index + 1).join("/");
			newPrefix = newPrefix ? newPrefix + "/" : newPrefix;
			setPrefix(newPrefix);
			loadFiles(currentBucket, currentRegion, newPrefix);
		}
	};

	// 获取面包屑路径
	const getBreadcrumbPaths = () => {
		if (!prefix) return [];
		return prefix.split("/").filter(Boolean);
	};

	// 上传文件
	const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		if (!file || !currentBucket) return;

		setLoading(true);
		setError("");
		setMessage("");

		const formData = new FormData();
		formData.append("file", file);
		formData.append("bucket", currentBucket);
		formData.append("region", currentRegion);
		formData.append("key", prefix + file.name);

		try {
			const res = await fetch("http://localhost:3000/tencentCos/upload", {
				method: "POST",
				body: formData
			});
			const data = await res.json();
			if (data.success) {
				setMessage(`上传成功: ${data.data.url}`);
				loadFiles(currentBucket, currentRegion, prefix);
			} else {
				setError(data.error || "上传失败");
			}
		} catch {
			setError("请求失败");
		} finally {
			setLoading(false);
			if (fileInputRef.current) {
				fileInputRef.current.value = "";
			}
		}
	};

	// 删除文件
	const handleDelete = async (key: string) => {
		if (!confirm(`确定删除 ${key}?`)) return;

		setLoading(true);
		setError("");
		try {
			const res = await fetch("http://localhost:3000/tencentCos/delete", {
				method: "DELETE",
				headers: {"Content-Type": "application/json"},
				body: JSON.stringify({bucket: currentBucket, region: currentRegion, key})
			});
			const data = await res.json();
			if (data.success) {
				setMessage("删除成功");
				loadFiles(currentBucket, currentRegion, prefix);
			} else {
				setError(data.error || "删除失败");
			}
		} catch {
			setError("请求失败");
		} finally {
			setLoading(false);
		}
	};

	// 打开获取URL弹窗
	const openUrlModal = async (file: FileItem) => {
		setSelectedFile(file);
		setFileDetail(null);
		setDomains([]);
		setSelectedDomain("");
		setWithSignature(false);
		setExpireValue(30);
		setExpireUnit("minutes");
		setGeneratedUrl("");
		setModalVisible(true);

		// 获取文件详情
		try {
			const res = await fetch(
				`http://localhost:3000/tencentCos/headObject?bucket=${currentBucket}&region=${currentRegion}&key=${encodeURIComponent(file.Key)}`
			);
			const data = await res.json();
			if (data.code === 0) {
				console.log("setFileDetail",data.result);
				setFileDetail(data.result);
			}
		} catch {
			// ignore
		}

		// 获取域名列表
		try {
			const res = await tencentCos.getBucketDomain({
				bucket: currentBucket,
				region: currentRegion
			});
			if (res.result?.DomainRule) {
				const domainList = res.result.DomainRule.filter((item: DomainRule) => item.Status === "ENABLED");
				setDomains(domainList);
				if (domainList.length > 0) {
					setSelectedDomain(domainList[0].Name);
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
		setFileDetail(null);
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
		if (!selectedFile) return;

		setLoading(true);
		try {
			const res = await fetch("http://localhost:3000/tencentCos/url", {
				method: "POST",
				headers: {"Content-Type": "application/json"},
				body: JSON.stringify({
					Bucket: currentBucket,
					Region: currentRegion,
					Key: selectedFile.Key,
					Sign: withSignature,
					Expires: withSignature ? getExpireSeconds() : undefined,
					Domain: selectedDomain || undefined
				})
			});
			const data = await res.json();
			if (data.code === 0) {
				setGeneratedUrl(data.result);
			} else {
				setError(data.message || "生成URL失败");
			}
		} catch {
			setError("请求失败");
		} finally {
			setLoading(false);
		}
	};

	// 复制URL
	const copyUrl = () => {
		if (urlInputRef.current) {
			urlInputRef.current.select();
			document.execCommand("copy");
			setMessage("已复制到剪贴板");
		}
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

	return (
		<div className="container">
			<div className="page-header">
				<Link to="/" className="back-link">&larr; 返回</Link>
				<h1>腾讯 COS</h1>
			</div>

			{/* 面包屑导航 */}
			<div className="breadcrumb">
				<span
					className={`breadcrumb-item ${!currentBucket ? "active" : ""}`}
					onClick={() => currentBucket ? navigateTo(-1) : void 0}
				>
					存储桶
				</span>
				{currentBucket && (
					<>
						<span className="breadcrumb-sep">/</span>
						<span
							className={`breadcrumb-item ${prefix === "" ? "active" : ""}`}
							onClick={() => getBreadcrumbPaths().length ? navigateTo(-2) : void 0}
						>
							{currentBucket}
						</span>
					</>
				)}
				{getBreadcrumbPaths().map((path, index) => (
					<span key={index}>
						<span className="breadcrumb-sep">/</span>
						<span
							className={`breadcrumb-item ${index === getBreadcrumbPaths().length - 1 ? "active" : ""}`}
							onClick={() => index === getBreadcrumbPaths().length - 1 ? void 0 : navigateTo(index)}
						>
							{path}
						</span>
					</span>
				))}
			</div>

			{/* 操作按钮 */}
			<div className="cos-actions">
				<input
					type="file"
					ref={fileInputRef}
					onChange={handleUpload}
					style={{display: "none"}}
				/>
				{currentBucket && (
					<button className="primary" onClick={() => fileInputRef.current?.click()} disabled={loading}>
						上传文件
					</button>
				)}
				<button onClick={refreshList} disabled={loading}>
					刷新列表
				</button>
			</div>

			{error && <div className="error">{error}</div>}
			{message && <div className="success">{message}</div>}
			{loading && <div className="loading">加载中...</div>}

			{/* 存储桶列表 */}
			{!currentBucket && (
				<div className="file-list flex-1">
					{buckets.length === 0 && !loading && <p className="empty">暂无存储桶</p>}
					{buckets.map((bucket) => (
						<div
							key={bucket.Name}
							className="file-item folder-item"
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

			{/* 文件和文件夹列表 */}
			{currentBucket && (
				<div className="file-list flex-1">
					{folders.length === 0 && files.length === 0 && !loading && (
						<p className="empty">暂无文件</p>
					)}
					{folders.map((folder) => (
						<div
							key={folder.Prefix}
							className="file-item folder-item"
							onClick={() => enterFolder(folder.Prefix)}
						>
							<div className="file-info">
								<span className="file-name">📁 {getFolderName(folder.Prefix)}</span>
							</div>
						</div>
					))}
					{files.map((file) => (
						<div key={file.Key} className="file-item">
							<div className="file-info">
								<span className="file-name">📄 {getFileName(file.Key)}</span>
								<span className="file-meta">
									{formatSize(file.Size)} | {new Date(file.LastModified).toLocaleString()}
								</span>
							</div>
							<div className="file-actions">
								<button onClick={() => openUrlModal(file)}>详情</button>
								<button className="danger" onClick={() => handleDelete(file.Key)}>删除</button>
							</div>
						</div>
					))}
				</div>
			)}

			{/* 弹窗 */}
			{modalVisible && selectedFile && (
				<div className="modal-overlay" onClick={closeModal}>
					<div className="modal" onClick={(e) => e.stopPropagation()}>
						<div className="modal-header">
							<h3>文件详情</h3>
							<button className="modal-close" onClick={closeModal}>&times;</button>
						</div>
						<div className="modal-body">
							{/* 文件信息 */}
							<div className="modal-section">
								<div className="detail-row">
									<span className="detail-label">文件名</span>
									<span className="detail-value">{getFileName(selectedFile.Key)}</span>
								</div>
								<div className="detail-row">
									<span className="detail-label">文件大小</span>
									<span className="detail-value">{formatSize(selectedFile.Size)}</span>
								</div>
								<div className="detail-row">
									<span className="detail-label">存储类型</span>
									<span className="detail-value">{formatStorageClass(selectedFile.StorageClass) || "-"}</span>
								</div>
								<div className="detail-row">
									<span className="detail-label">修改时间</span>
									<span className="detail-value">{new Date(selectedFile.LastModified).toLocaleString()}</span>
								</div>
								<div className="detail-row">
									<span className="detail-label">ETag</span>
									<span className="detail-value code">{selectedFile.ETag.replace(/"/g, "")}</span>
								</div>
							</div>

							{/* URL设置 */}
							<div className="modal-section">
								<div className="form-group">
									<label>自定义域名</label>
									<select value={selectedDomain} onChange={(e) => setSelectedDomain(e.target.value)}>
										<option value="">默认域名</option>
										{domains.map((domain) => (
											<option key={domain.Name} value={domain.Name}>{domain.Name}</option>
										))}
									</select>
								</div>

								<div className="form-group">
									<label className="checkbox-label">
										<input
											type="checkbox"
											checked={withSignature}
											onChange={(e) => setWithSignature(e.target.checked)}
										/>
										带签名访问
									</label>
								</div>

								{withSignature && (
									<div className="form-group expire-group">
										<label>有效期</label>
										<div className="expire-inputs">
											<input
												type="number"
												value={expireValue}
												onChange={(e) => setExpireValue(parseInt(e.target.value) || 1)}
												min={1}
											/>
											<select value={expireUnit} onChange={(e) => setExpireUnit(e.target.value as typeof expireUnit)}>
												<option value="minutes">分钟</option>
												<option value="hours">小时</option>
												<option value="days">天</option>
											</select>
										</div>
									</div>
								)}
							</div>

							{/* 生成URL */}
							<div className="modal-section">
								<button className="btn-primary btn-block" onClick={generateUrl} disabled={loading}>
									生成URL
								</button>
								{generatedUrl && (
									<div className="url-result">
										<input
											ref={urlInputRef}
											type="text"
											readOnly
											value={generatedUrl}
										/>
										<button className="btn-copy" onClick={copyUrl}>复制</button>
									</div>
								)}
							</div>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}