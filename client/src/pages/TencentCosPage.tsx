import {useState, useRef, useEffect, useCallback, useMemo} from "react";
import {Link} from "react-router-dom";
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
  Spin
} from "antd";
import {FileOutlined, DeleteOutlined, LockOutlined, UnlockOutlined} from "@ant-design/icons";
import {useVirtualizer} from "@tanstack/react-virtual";
import {tencentCos} from "../http";
import {utils} from "../utils";

const ITEM_HEIGHT = 56;
const ITEM_GAP = 10;
const BREADCRUMB_CACHE_KEY = "t_cos_breadcrumb_cache";

export default function TencentCosPage() {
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
  const deleteLockedStorageKey = "t_cos_delete_locked";
  const [deleteLocked, setDeleteLocked] = useState(!(localStorage.getItem(deleteLockedStorageKey) === "false"));
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 上传弹窗相关
  const [uploadModalVisible, setUploadModalVisible] = useState(false);
  const [uploadFiles, setUploadFiles] = useState<UploadFileItem[]>([]);
  const [uploading, setUploading] = useState(false);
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
    return currentBucket + "_t_cos_selected_domain";
  }

  // 保存面包屑状态到 localStorage
  const saveBreadcrumbCache = useCallback((bucket: string, region: string, prefixPath: string) => {
    localStorage.setItem(BREADCRUMB_CACHE_KEY, JSON.stringify({
      bucket,
      region,
      prefix: prefixPath
    }));
  }, []);

  // 清除面包屑缓存
  const clearBreadcrumbCache = useCallback(() => {
    localStorage.removeItem(BREADCRUMB_CACHE_KEY);
  }, []);

  // 获取存储桶列表
  const loadBuckets = useCallback(async () => {
    setLoading(true);

    const res = await tencentCos.getService();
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
      const cache = localStorage.getItem(BREADCRUMB_CACHE_KEY);
      if (cache) {
        const {bucket, region, prefix: cachedPrefix} = JSON.parse(cache);
        // 验证缓存的桶是否存在于当前桶列表中
        if (bucket && region && bucketList.some((b: TencentCos.BucketItem) => b.Name === bucket)) {
          setCurrentBucket(bucket);
          setCurrentRegion(region);
          setPrefix(cachedPrefix || "");
          loadFiles(bucket, region, cachedPrefix || "", true, undefined, "");
        } else {
          clearBreadcrumbCache();
        }
      }
    } catch {
      clearBreadcrumbCache();
    }
  }, [clearBreadcrumbCache]);

  // 初始化加载存储桶列表
  useEffect(() => {
    loadBuckets();
  }, [loadBuckets]);

  // 选择存储桶
  const selectBucket = (bucket: TencentCos.BucketItem) => {
    setCurrentBucket(bucket.Name);
    setCurrentRegion(bucket.Location);
    setPrefix("");
    setFolders([]);
    setFiles([]);
    setNextMarker("");
    setHasMore(false);
    setSearchKeyword("");
    saveBreadcrumbCache(bucket.Name, bucket.Location, "");
    loadFiles(bucket.Name, bucket.Location, "", true, undefined, "");
  };

  // 加载文件列表
  const loadFiles = async (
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

    const res = await tencentCos.fileList({
      Bucket: bucket,
      Region: region,
      Prefix: prefixPath,
      MaxKeys: PAGE_SIZE,
      Delimiter: "/",
      Marker: marker || "",
      SearchKeyword: keyword?.trim() || void 0
    });

    if (res.code === 200) {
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
    if (hasMore && !loadingMore && !loading && currentBucket) {
      loadFiles(currentBucket, currentRegion, prefix, false, nextMarker, searchKeyword);
    }
  }, [hasMore, loadingMore, loading, currentBucket, currentRegion, prefix, nextMarker, searchKeyword]);

  const refreshList = () => {
    if (currentBucket) {
      loadFiles(currentBucket, currentRegion, prefix, true, undefined, searchKeyword);
    } else {
      setSearchKeyword("");
      setCurrentBucket("");
      setCurrentRegion("");
      setPrefix("");
      setFolders([]);
      setFiles([]);
      setNextMarker("");
      setHasMore(false);
      setBuckets([]);
      loadBuckets();
    }
  };

  // 进入文件夹
  const enterFolder = (folderPrefix: string) => {
    setPrefix(folderPrefix);
    setNextMarker("");
    setHasMore(false);
    setSearchKeyword("");
    saveBreadcrumbCache(currentBucket, currentRegion, folderPrefix);
    loadFiles(currentBucket, currentRegion, folderPrefix, true, undefined, "");
  };

  // 面包屑导航 - 返回指定层级
  const navigateTo = (index: number) => {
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
      loadFiles(currentBucket, currentRegion, newPrefix, true, undefined, "");
    }
  };

  // 获取面包屑路径
  const getBreadcrumbPaths = () => {
    if (!prefix) return [];
    return prefix.split("/").filter(Boolean);
  };

  // 打开上传弹窗
  const openUploadModal = async () => {
    setUploadFiles([]);
    setUploadWithSignature(false);
    setUploadExpireValue(30);
    setUploadExpireUnit("minutes");
    setUploadModalVisible(true);

    // 获取域名列表
    try {
      const res = await tencentCos.getBucketDomain({
        Bucket: currentBucket,
        Region: currentRegion
      });
      if (res.result?.DomainRule) {
        const domainList = res.result.DomainRule.filter((item: TencentCos.DomainRule) => item.Status === "ENABLED");
        setUploadDomains(domainList);
        const cacheDomain = localStorage.getItem(getSelectedDomainStorageKey());
        if (cacheDomain && [...defaultDomains, ...domainList].some(item => item.Name === cacheDomain)) {
          setUploadSelectedDomain(cacheDomain);
        } else {
          setUploadSelectedDomain(DomainNameMap.REST);
        }
      }
    } catch {
      // ignore
    }
  };

  // 关闭上传弹窗
  const closeUploadModal = () => {
    setUploadModalVisible(false);
    setUploadFiles([]);
    setUploadDomains([]);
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

  // 添加文件到列表
  const addFiles = (files: File[]) => {
    const newFiles: UploadFileItem[] = files.map(file => ({
      id: Date.now().toString() + Math.random().toString(36).slice(2),
      file,
      preview: isImage(file.type) ? URL.createObjectURL(file) : "",
      status: "pending" as const,
      progress: 0
    }));
    setUploadFiles(prev => [...prev, ...newFiles]);
  };

  // 移除文件
  const removeFile = (id: string) => {
    setUploadFiles(prev => {
      const file = prev.find(f => f.id === id);
      if (file?.preview) {
        URL.revokeObjectURL(file.preview);
      }
      return prev.filter(f => f.id !== id);
    });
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
    if (pendingFiles.length === 0) return;

    setUploading(true);

    for (const item of pendingFiles) {
      // 更新状态为上传中
      setUploadFiles(prev => prev.map(f =>
        f.id === item.id ? {...f, status: "uploading", progress: 0} : f
      ));

      try {
        const res = await tencentCos.uploadFile({
          Bucket: currentBucket,
          Region: currentRegion,
          Prefix: prefix,
          files: [item.file],
          urlConfig: buildUploadUrlConfig()
        });

        if (res.code === 200 && res.result?.files?.[0]) {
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

    setUploading(false);
    loadFiles(currentBucket, currentRegion, prefix, true, undefined, searchKeyword);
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

        if (res.code === 200 && res.result?.Url) {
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

  // 删除文件
  const handleDelete = async (key: string) => {
    setLoading(true);
    const res = await tencentCos.deleteFile({
      Bucket: currentBucket,
      Region: currentRegion,
      Key: key
    });
    if (res.code === 200) {
      notification.success({
        title: "提示",
        description: "删除成功"
      });
      loadFiles(currentBucket, currentRegion, prefix, true, undefined, searchKeyword);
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
      loadFiles(currentBucket, currentRegion, prefix, true, undefined, searchKeyword);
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
        Bucket: currentBucket,
        Region: currentRegion
      });
      if (res.result?.DomainRule) {
        const domainList = res.result.DomainRule.filter((item: TencentCos.DomainRule) => item.Status === "ENABLED");
        setDomains(domainList);
        const cacheDomain = localStorage.getItem(getSelectedDomainStorageKey());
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
    if (!selectedFile) {
      return "";
    }

    setLoading(true);
    const res = await tencentCos.getUrl({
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
    if (res.code === 200) {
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
    localStorage.setItem(getSelectedDomainStorageKey(), value);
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
        {currentBucket && (
          <Button type="primary" onClick={openUploadModal} disabled={loading}>
            上传文件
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
              localStorage.setItem(deleteLockedStorageKey, String(!deleteLocked));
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
              <label className="shrink-0">名称：</label>
              <Input value={searchKeyword} placeholder="模糊搜索" allowClear
                     onKeyDown={e => e.keyCode === 13 && refreshList()}
                     onChange={e => setSearchKeyword(e.target.value)}/>
            </div>
          )}
          <Button type="primary" onClick={refreshList} disabled={loading}>
            刷新列表
          </Button>
        </div>
      </div>

      {loading && <div className="loading">加载中...</div>}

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
              <label style={{display: "block", marginBottom: 8}}>自定义域名</label>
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
                <label style={{marginRight: 8}}>有效期</label>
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
        onCancel={closeUploadModal}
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
          <Button key="close" onClick={closeUploadModal}>
            关闭
          </Button>,
          <Button
            key="upload"
            type="primary"
            onClick={doUpload}
            loading={uploading}
            disabled={uploadFiles.filter(f => f.status === "pending").length === 0}
          >
            {getUploadButtonText()}
          </Button>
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
        <div style={{marginBottom: 16, padding: 12, background: "#fafafa", borderRadius: 8, flexShrink: 0}}>
          <div style={{marginBottom: 12, display: "flex", alignItems: "center", gap: 8}}>
            <label style={{display: "block", fontWeight: 500, flexShrink: 0}}>自定义域名</label>
            <Select
              value={uploadSelectedDomain}
              onChange={(value) => {
                setUploadSelectedDomain(value);
                localStorage.setItem(getSelectedDomainStorageKey(), value);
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
              checked={uploadWithSignature}
              onChange={(e) => setUploadWithSignature(e.target.checked)}
            >
              带签名访问
            </Checkbox>
          </div>

          {uploadWithSignature && (
            <div style={{display: "flex", alignItems: "center"}}>
              <label style={{marginRight: 8}}>有效期</label>
              <Space>
                <InputNumber
                  value={uploadExpireValue}
                  onChange={(v) => setUploadExpireValue(v || 1)}
                  min={1}
                  style={{width: 100}}
                />
                <Select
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
                  background: "#fafafa",
                  borderRadius: 8,
                  gap: 12
                }}
              >
                {/* 缩略图 */}
                {item.preview ? (
                  <img
                    draggable={false}
                    src={item.preview}
                    alt={item.file.name}
                    onClick={() => setPreviewImage(item.preview)}
                    style={{
                      width: 48,
                      height: 48,
                      objectFit: "cover",
                      borderRadius: 4,
                      flexShrink: 0,
                      cursor: "pointer"
                    }}
                  />
                ) : (
                  <div style={{
                    width: 48,
                    height: 48,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    background: "#f5f5f5",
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
                    <div style={{color: "#999"}}>{formatFileSize(item.file.size)}</div>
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
                {item.status === "pending" && (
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

      {/* 创建文件夹弹窗 */}
      <Modal
        title="新建文件夹"
        open={createFolderModalVisible}
        onCancel={closeCreateFolderModal}
        onOk={handleCreateFolder}
        confirmLoading={createFolderLoading}
        okText="创建"
        cancelText="取消"
        centered
      >
        <div style={{marginBottom: 8}}>
          <label style={{display: "block", marginBottom: 8}}>文件夹名称</label>
          <Input
            value={createFolderName}
            onChange={e => setCreateFolderName(e.target.value)}
            placeholder="请输入文件夹名称"
            onKeyDown={e => e.keyCode === 13 && handleCreateFolder()}
            autoFocus
          />
        </div>
        {prefix && (
          <div style={{color: "#999", fontSize: 12}}>
            将在 <code style={{background: "#f5f5f5", padding: "2px 6px", borderRadius: 4}}>{prefix}</code> 下创建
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
                    {Number.parseInt(item.data.Size) > 0 && (<Popconfirm
                      title="确认删除"
                      placement="topRight"
                      description={`确定删除 ${getFileName(item.data.Key)}?`}
                      onConfirm={() => onDelete(item.data.Key)}
                      okText="确定"
                      cancelText="取消"
                      disabled={deleteLocked}
                    >
                      <Button type={deleteLocked ? "default" : "primary"} danger={!deleteLocked}>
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