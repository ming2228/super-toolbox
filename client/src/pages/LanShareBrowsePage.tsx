import {useCallback, useEffect, useMemo, useState} from "react";
import type {ReactNode} from "react";
import {Link, useNavigate, useParams} from "react-router-dom";
import {
	Breadcrumb,
	Button,
	Empty,
	Flex,
	Spin,
	Table,
	Typography
} from "antd";
import {
	FileOutlined,
	FolderOutlined,
	HomeOutlined,
	PlayCircleOutlined,
	ReloadOutlined
} from "@ant-design/icons";
import localFiles, {
	type LocalFilesDirEntry,
	fileUrl,
	sharePagePath
} from "../http/localFiles.ts";
import PlyrPlayer from "../components/PlyrPlayer.tsx";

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
	const [singleFile, setSingleFile] = useState<{
		name: string;
		size: number;
		isVideo: boolean;
		path: string;
	} | null>(null);

	const load = useCallback(async () => {
		if (!project) return;
		setLoading(true);
		setError("");
		setPlaying(null);
		setSingleFile(null);
		try {
			const res = await localFiles.listDir(project, relPath);
			if (res.code === 200 && res.result) {
				const data = res.result as {
					entries?: LocalFilesDirEntry[];
					type?: string;
					name?: string;
					size?: number;
					isVideo?: boolean;
					path?: string;
				};
				if (data.type === "file") {
					setEntries([]);
					setSingleFile({
						name: data.name || "",
						size: data.size || 0,
						isVideo: Boolean(data.isVideo),
						path: data.path || relPath
					});
					if (data.isVideo) setPlaying(data.path || relPath);
				} else {
					setEntries(data.entries || []);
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
		const next = joinPath(relPath, row.name);
		if (row.type === "dir") {
			navigate(sharePagePath(project, next));
			return;
		}
		if (row.isVideo) {
			setPlaying(next);
			return;
		}
		window.open(fileUrl(project, next), "_blank");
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
						{playing ? (
							<Flex vertical gap="small" style={{marginBottom: 16}}>
								<PlyrPlayer
									key={playing}
									src={fileUrl(project, playing)}
									autoPlay
									projectId={project}
									relPath={playing}
								/>
								<Text type="secondary">{playing}</Text>
								{!singleFile ? (
									<Button onClick={() => setPlaying(null)}>关闭播放</Button>
								) : null}
							</Flex>
						) : null}

						{singleFile && !singleFile.isVideo ? (
							<Flex vertical gap="small" align="flex-start">
								<Text>
									{singleFile.name}（{formatSize(singleFile.size)}）
								</Text>
								<Button type="primary" href={fileUrl(project, singleFile.path)} target="_blank">
									打开 / 下载
								</Button>
							</Flex>
						) : null}

						{!singleFile ? (
							<Table
								rowKey="name"
								size="middle"
								pagination={false}
								dataSource={entries}
								locale={{emptyText: loading ? "加载中…" : "空目录"}}
								onRow={(row) => ({
									onClick: () => openEntry(row),
									style: {cursor: "pointer"}
								})}
								columns={[
									{
										title: "名称",
										dataIndex: "name",
										render: (name: string, row) => (
											<Flex align="center" gap={8}>
												{row.type === "dir" ? (
													<FolderOutlined style={{color: "#faad14"}} />
												) : row.isVideo ? (
													<PlayCircleOutlined style={{color: "#1677ff"}} />
												) : (
													<FileOutlined />
												)}
												<Flex vertical gap={0}>
													<Text>{row.displayName || name}</Text>
													{row.displayName && row.displayName !== name ? (
														<Text type="secondary" style={{fontSize: 12}}>
															{name}
														</Text>
													) : null}
												</Flex>
											</Flex>
										)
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
									}
								]}
							/>
						) : null}
					</Spin>
				)}
			</Flex>
		</div>
	);
}
