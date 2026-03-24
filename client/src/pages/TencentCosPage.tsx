import {useState, useRef, useEffect} from "react";
import {Link} from "react-router-dom";
import {tencentCos} from "../http";

const API_BASE = "http://localhost:3000/tencentCos";

interface FileItem {
	Key: string;
	LastModified: string;
	Size: number;
	ETag: string;
}

export default function TencentCosPage() {
	const [files, setFiles] = useState<FileItem[]>([]);
	const [loading, setLoading] = useState(false);
	const [message, setMessage] = useState("");
	const [error, setError] = useState("");
	const fileInputRef = useRef<HTMLInputElement>(null);

	const getService = () => {
		tencentCos.getService().then(res => {
			console.log("getService", res);
		});
	};

	const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		if (!file) return;

		setLoading(true);
		setError("");
		setMessage("");

		const formData = new FormData();
		formData.append("file", file);

		try {
			const res = await fetch(`${API_BASE}/upload`, {
				method: "POST",
				body: formData
			});
			const data = await res.json();
			if (data.success) {
				setMessage(`上传成功: ${data.data.url}`);
				handleList();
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

	const handleList = async () => {
		setLoading(true);
		setError("");
		try {
			await tencentCos.fileList({
				bucket: "notes-1308138727",
				region: "ap-chongqing",
				prefix: "image"
			});
		} catch {
			setError("请求失败");
		} finally {
			setLoading(false);
		}
	};

	const handleDelete = async (key: string) => {
		if (!confirm(`确定删除 ${key}?`)) return;

		setLoading(true);
		setError("");
		try {
			const res = await fetch(`${API_BASE}/delete`, {
				method: "DELETE",
				headers: {"Content-Type": "application/json"},
				body: JSON.stringify({key})
			});
			const data = await res.json();
			if (data.success) {
				setMessage("删除成功");
				handleList();
			} else {
				setError(data.error || "删除失败");
			}
		} catch {
			setError("请求失败");
		} finally {
			setLoading(false);
		}
	};

	const handleGetUrl = async (key: string) => {
		setLoading(true);
		setError("");
		try {
			const res = await fetch(`${API_BASE}/url?key=${encodeURIComponent(key)}`);
			const data = await res.json();
			if (data.success) {
				setMessage(`访问URL: ${data.data.url}`);
			} else {
				setError(data.error || "获取URL失败");
			}
		} catch {
			setError("请求失败");
		} finally {
			setLoading(false);
		}
	};

	const formatSize = (bytes: number) => {
		if (bytes < 1024) return bytes + " B";
		if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(2) + " KB";
		return (bytes / (1024 * 1024)).toFixed(2) + " MB";
	};


	useEffect(() => {
		let ignore = false;

		if (!ignore) {
			getService();
		}

		return () => {
			ignore = true;
		};
	}, []);

	return (
		<div className="container">
			<div className="page-header">
				<Link to="/" className="back-link">&larr; 返回</Link>
				<h1>腾讯 COS</h1>
			</div>

			<div className="cos-actions">
				<input
					type="file"
					ref={fileInputRef}
					onChange={handleUpload}
					style={{display: "none"}}
				/>
				<button className="primary" onClick={() => fileInputRef.current?.click()} disabled={loading}>
					上传文件
				</button>
				<button onClick={handleList} disabled={loading}>
					刷新列表
				</button>
			</div>

			{error && <div className="error">{error}</div>}
			{message && <div className="success">{message}</div>}

			{loading && <div className="loading">加载中...</div>}

			<div className="file-list">
				{files.length === 0 && !loading && <p className="empty">暂无文件</p>}
				{files.map((file) => (
					<div key={file.Key} className="file-item">
						<div className="file-info">
							<span className="file-name">{file.Key}</span>
							<span className="file-meta">
                {formatSize(file.Size)} | {new Date(file.LastModified).toLocaleString()}
              </span>
						</div>
						<div className="file-actions">
							<button onClick={() => handleGetUrl(file.Key)}>获取URL</button>
							<button className="danger" onClick={() => handleDelete(file.Key)}>删除</button>
						</div>
					</div>
				))}
			</div>
		</div>
	);
}