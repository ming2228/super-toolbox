import {useCallback, useEffect, useRef, useState} from "react";
import {
	Alert,
	Button,
	Card,
	Checkbox,
	Flex,
	Form,
	Input,
	List,
	Modal,
	Popconfirm,
	Popover,
	QRCode,
	Space,
	Spin,
	Switch,
	Table,
	Typography,
	message
} from "antd";
import {useKeepAliveActive} from "../layout/keepAliveActive.ts";
import {
	CopyOutlined,
	DeleteOutlined,
	EditOutlined,
	FolderOpenOutlined,
	FolderOutlined,
	LinkOutlined,
	PlusOutlined,
	ReloadOutlined,
	SettingOutlined,
	UpOutlined
} from "@ant-design/icons";
import localFiles, {
	type HostFsBrowseResult,
	type InboxEntry,
	type InboxStatus,
	type LocalFilesProject,
	type LocalFilesProjectInput,
	getZipJob,
	sharePagePath,
	zipJobFileUrl
} from "../http/localFiles.ts";
import {copyToClipboard, startBrowserDownload} from "../utils/utils.ts";
import {buildLanUploadUrl} from "../utils/lanReceiveUrl.ts";

function buildShareUrl(host: string, sharePath: string): string {
	const {protocol, port} = window.location;
	const portPart = port ? `:${port}` : "";
	return `${protocol}//${host}${portPart}${sharePath}`;
}

function currentLanUploadUrl(host: string, key?: string): string {
	const {protocol, port} = window.location;
	return buildLanUploadUrl({protocol, host, port, key});
}

function formatInboxSize(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
	return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const ZIP_POLL_MS = 800;

const {Title, Text, Paragraph} = Typography;

type ProjectFormValues = {
	name: string;
	route: string;
	folders: {id?: string; name: string; alias: string; rootPath: string}[];
};

const ALIAS_RULE = {
	pattern: /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,62}[a-zA-Z0-9])?$/,
	message: "仅字母数字下划线短横线，且不以符号开头或结尾"
};

export default function LanShareConfigPage() {
	const keepAliveActive = useKeepAliveActive();
	const [projects, setProjects] = useState<LocalFilesProject[]>([]);
	const [togglingProjectIds, setTogglingProjectIds] = useState<Set<string>>(new Set());
	const [loading, setLoading] = useState(false);
	const [modalOpen, setModalOpen] = useState(false);
	const [editing, setEditing] = useState<LocalFilesProject | null>(null);
	const [form] = Form.useForm<ProjectFormValues>();

	const [pickerOpen, setPickerOpen] = useState(false);
	const [pickerLoading, setPickerLoading] = useState(false);
	const [pickerFolderIndex, setPickerFolderIndex] = useState<number | null>(null);
	const [pickerMode, setPickerMode] = useState<"project" | "inbox">("project");
	const [browse, setBrowse] = useState<HostFsBrowseResult | null>(null);
	const [lanAddresses, setLanAddresses] = useState<string[]>([]);
	const [copyPopoverKey, setCopyPopoverKey] = useState<string | null>(null);

	const [inboxStatus, setInboxStatus] = useState<InboxStatus | null>(null);
	const [inboxEntries, setInboxEntries] = useState<InboxEntry[]>([]);
	const [inboxListLoading, setInboxListLoading] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [inboxStoragePath, setInboxStoragePath] = useState("");
	const [inboxPassword, setInboxPassword] = useState("");
	const [inboxPasswordLoaded, setInboxPasswordLoaded] = useState("");
	const [inboxSharePassword, setInboxSharePassword] = useState("");
	const [clearPassword, setClearPassword] = useState(false);
	const [zippingNames, setZippingNames] = useState<Record<string, boolean>>({});
	const [deletingNames, setDeletingNames] = useState<Record<string, boolean>>({});
	const [inboxRefreshing, setInboxRefreshing] = useState(false);
	const pageAliveRef = useRef(true);
	const inboxAdmin = Boolean(inboxStatus?.isLocal);
	const inboxOn = Boolean(inboxStatus?.enabled);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const [res, inboxRes] = await Promise.all([localFiles.listProjects(), localFiles.inboxStatus()]);
			if (res.code === 200 && res.result) {
				setProjects(res.result);
			} else {
				message.error(res.message || "加载失败");
			}
			if (inboxRes.code === 200 && inboxRes.result) {
				setInboxStatus(inboxRes.result);
			}
		} catch {
			message.error("请求失败");
		} finally {
			setLoading(false);
		}
	}, []);

	const refreshInboxStatus = useCallback(async () => {
		try {
			const inboxRes = await localFiles.inboxStatus();
			if (inboxRes.code === 200 && inboxRes.result) {
				setInboxStatus(inboxRes.result);
			}
		} catch {
			// 开关/设置后再拉一次
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	useEffect(() => {
		pageAliveRef.current = true;
		return () => {
			pageAliveRef.current = false;
		};
	}, []);

	useEffect(() => {
		void (async () => {
			try {
				const res = await localFiles.getLanAddresses();
				if (res.code === 200 && res.result?.addresses) {
					setLanAddresses(res.result.addresses);
				}
			} catch {
				// 复制局域网链接时再提示
			}
		})();
	}, []);

	useEffect(() => {
		if (!inboxOn) {
			setInboxSharePassword("");
			return;
		}
		let cancelled = false;
		void (async () => {
			try {
				const res = await localFiles.getInboxSettings();
				if (cancelled) return;
				if (res.code === 200 && res.result) {
					setInboxSharePassword(res.result.password || "");
				}
			} catch {
				// 二维码仍可显示无密钥地址
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [inboxOn, inboxStatus?.hasPassword]);

	useEffect(() => {
		if (!keepAliveActive || !inboxStatus?.enabled) {
			if (!inboxStatus?.enabled) setInboxEntries([]);
			return;
		}
		let cancelled = false;
		const tick = async () => {
			try {
				const res = await localFiles.inboxList();
				if (cancelled) return;
				if (res.code === 200 && res.result) {
					setInboxEntries(res.result);
				}
			} catch {
				// 轮询失败不刷屏
			} finally {
				if (!cancelled) setInboxListLoading(false);
			}
		};
		setInboxListLoading(true);
		void tick();
		const id = setInterval(() => void tick(), 3000);
		return () => {
			cancelled = true;
			clearInterval(id);
		};
	}, [keepAliveActive, inboxStatus?.enabled]);

	const loadBrowse = useCallback(async (dirPath?: string) => {
		setPickerLoading(true);
		try {
			const res = await localFiles.browseHostFs(dirPath);
			if (res.code === 200 && res.result) {
				setBrowse(res.result);
			} else {
				message.error(res.message || "无法浏览目录");
			}
		} catch {
			message.error("浏览目录失败");
		} finally {
			setPickerLoading(false);
		}
	}, []);

	const openCreate = () => {
		setEditing(null);
		form.setFieldsValue({
			name: "",
			route: "",
			folders: [{name: "", alias: "", rootPath: ""}]
		});
		setModalOpen(true);
	};

	const openEdit = (row: LocalFilesProject) => {
		setEditing(row);
		form.setFieldsValue({
			name: row.name,
			route: row.route,
			folders: row.folders.map((f) => ({
				id: f.id,
				name: f.name,
				alias: f.alias,
				rootPath: f.rootPath
			}))
		});
		setModalOpen(true);
	};

	const openPicker = (index: number) => {
		const folders = form.getFieldValue("folders") as ProjectFormValues["folders"] | undefined;
		const current = folders?.[index]?.rootPath?.trim();
		setPickerMode("project");
		setPickerFolderIndex(index);
		setPickerOpen(true);
		void loadBrowse(current || undefined);
	};

	const openInboxPicker = () => {
		if (!inboxAdmin) return;
		setPickerMode("inbox");
		setPickerFolderIndex(null);
		setPickerOpen(true);
		void loadBrowse(inboxStoragePath.trim() || undefined);
	};

	const confirmPick = () => {
		if (!browse || browse.path === "") {
			message.warning("请进入具体目录后再选择（不能选盘符根列表）");
			return;
		}
		if (pickerMode === "inbox") {
			if (!inboxAdmin) return;
			setInboxStoragePath(browse.path);
			setPickerOpen(false);
			return;
		}
		if (pickerFolderIndex == null) return;
		const folders = [...(form.getFieldValue("folders") as ProjectFormValues["folders"])];
		const prev = folders[pickerFolderIndex];
		const dirName = browse.path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || "";
		const nextName = dirName || prev?.name || "";
		let nextAlias = prev?.alias?.trim() ? prev.alias : "";
		if (!nextAlias && dirName) {
			const slug = dirName
				.replace(/[^a-zA-Z0-9_-]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 64);
			if (/^[a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,62}[a-zA-Z0-9])?$/.test(slug)) {
				nextAlias = slug;
			}
		}
		folders[pickerFolderIndex] = {
			...prev,
			rootPath: browse.path,
			name: nextName,
			alias: nextAlias || prev?.alias || ""
		};
		form.setFieldsValue({folders});
		setPickerOpen(false);
		setPickerFolderIndex(null);
	};

	const handleSubmit = async () => {
		const values = await form.validateFields();
		const payload: LocalFilesProjectInput = {
			name: values.name.trim(),
			route: values.route.trim(),
			folders: values.folders.map((f) => ({
				id: f.id,
				name: f.name.trim(),
				alias: f.alias.trim(),
				rootPath: f.rootPath.trim()
			}))
		};
		const res = editing
			? await localFiles.updateProject(editing.id, payload)
			: await localFiles.createProject(payload);
		if (res.code === 200) {
			message.success(editing ? "已更新" : "已创建，默认未启用");
			setModalOpen(false);
			await load();
		} else {
			message.error(res.message || "保存失败");
		}
	};

	const handleDelete = async (id: string) => {
		const res = await localFiles.deleteProject(id);
		if (res.code === 200) {
			message.success("已删除");
			await load();
		} else {
			message.error(res.message || "删除失败");
		}
	};

	const handleToggleProject = async (id: string, enabled: boolean) => {
		setTogglingProjectIds((prev) => new Set(prev).add(id));
		try {
			const res = await localFiles.setProjectEnabled(id, enabled);
			const updated = res.result;
			if (res.code === 200 && updated) {
				setProjects((prev) => prev.map((project) => project.id === id ? updated : project));
				message.success(enabled ? "分享已启用" : "分享已关闭");
			} else {
				message.error(res.message || "切换失败");
			}
		} catch {
			message.error("切换失败");
		} finally {
			setTogglingProjectIds((prev) => {
				const next = new Set(prev);
				next.delete(id);
				return next;
			});
		}
	};

	const copyText = async (text: string) => {
		try {
			await copyToClipboard(text);
			message.success("已复制");
			setCopyPopoverKey(null);
		} catch {
			message.error("复制失败");
		}
	};

	const copyLocalLink = (sharePath: string) => {
		void copyText(buildShareUrl("localhost", sharePath));
	};

	const copyLanLink = async (sharePath: string) => {
		let addresses = lanAddresses;
		if (!addresses.length) {
			try {
				const res = await localFiles.getLanAddresses();
				if (res.code === 200 && res.result?.addresses) {
					addresses = res.result.addresses;
					setLanAddresses(addresses);
				}
			} catch {
				message.error("获取局域网地址失败");
				return;
			}
		}
		const ip = addresses[0];
		if (!ip) {
			message.warning("未检测到局域网 IP");
			return;
		}
		await copyText(buildShareUrl(ip, sharePath));
	};

	const copyReceiveUrl = () => {
		void copyLanLink("/lan-upload");
	};

	const receiveQrUrl = currentLanUploadUrl(
		lanAddresses[0] || window.location.hostname,
		inboxSharePassword
	);

	const openInboxSettings = async () => {
		setClearPassword(false);
		let storagePath = inboxStatus?.storagePath?.trim() || "";
		let password = "";
		try {
			const res = await localFiles.getInboxSettings();
			if (res.code === 200 && res.result) {
				storagePath = res.result.storagePath?.trim() || storagePath;
				password = res.result.password || "";
			}
		} catch {
			// 回填失败则目录用当前状态，密码留空
		}
		setInboxStoragePath(storagePath);
		setInboxPassword(password);
		setInboxPasswordLoaded(password);
		setSettingsOpen(true);
	};

	const handleInboxSwitch = async (
		checked: boolean,
		e: React.MouseEvent<HTMLButtonElement> | React.KeyboardEvent<HTMLButtonElement>
	) => {
		if (!inboxAdmin) return;
		if (checked) {
			if (!inboxStatus?.hasStorage) {
				e.preventDefault();
				void openInboxSettings();
				return;
			}
			const res = await localFiles.inboxEnable();
			if (res.code === 200) {
				await refreshInboxStatus();
			} else {
				if (res.code === 400) void openInboxSettings();
				message.error(res.message || "开启失败");
			}
			return;
		}
		const res = await localFiles.inboxDisable();
		if (res.code === 200) {
			setInboxEntries([]);
			await refreshInboxStatus();
		} else {
			message.error(res.message || "关闭失败");
		}
	};

	const handleInboxSettingsSubmit = async () => {
		if (!inboxAdmin) return;
		let storagePath = inboxStoragePath.trim();
		if (!storagePath && inboxStatus?.hasStorage && inboxStatus.storagePath?.trim()) {
			storagePath = inboxStatus.storagePath.trim();
		}
		if (!storagePath) {
			message.warning("请选择存储目录");
			return;
		}
		const body: {storagePath: string; password?: string; clearPassword?: boolean} = {storagePath};
		if (clearPassword) {
			body.clearPassword = true;
		} else if (inboxPassword && inboxPassword !== inboxPasswordLoaded) {
			body.password = inboxPassword;
		}
		const res = await localFiles.inboxSettings(body);
		if (res.code === 200) {
			message.success("已保存");
			setSettingsOpen(false);
			setInboxPassword("");
			setClearPassword(false);
			setInboxSharePassword(clearPassword ? "" : inboxPassword || inboxSharePassword);
			await refreshInboxStatus();
		} else {
			message.error(res.message || "保存失败");
		}
	};

	const handleInboxRefresh = async () => {
		setInboxRefreshing(true);
		setInboxListLoading(true);
		try {
			const inboxRes = await localFiles.inboxStatus();
			if (inboxRes.code !== 200 || !inboxRes.result) {
				message.error(inboxRes.message || "刷新失败");
				return;
			}
			setInboxStatus(inboxRes.result);
			if (!inboxRes.result.enabled) {
				setInboxEntries([]);
				return;
			}
			const listRes = await localFiles.inboxList();
			if (listRes.code === 200 && listRes.result) {
				setInboxEntries(listRes.result);
			} else {
				message.error(listRes.message || "刷新失败");
			}
		} catch {
			message.error("刷新失败");
		} finally {
			setInboxRefreshing(false);
			setInboxListLoading(false);
		}
	};

	const handleInboxReveal = async (row: InboxEntry) => {
		const res = await localFiles.inboxReveal({name: row.type === "dir" ? row.name : undefined});
		if (res.code !== 200) {
			message.error(res.message || "无法打开");
		}
	};

	const handleInboxDelete = async (row: InboxEntry) => {
		if (deletingNames[row.name]) return;
		setDeletingNames((prev) => ({...prev, [row.name]: true}));
		try {
			const res = await localFiles.inboxDelete({name: row.name});
			if (!pageAliveRef.current) return;
			if (res.code === 200) {
				setInboxEntries((prev) => prev.filter((item) => item.name !== row.name));
				message.success("已删除");
			} else {
				message.error(res.message || "删除失败");
			}
		} catch (err) {
			if (!pageAliveRef.current) return;
			message.error(err instanceof Error ? err.message : "删除失败");
		} finally {
			if (pageAliveRef.current) {
				setDeletingNames((prev) => {
					const next = {...prev};
					delete next[row.name];
					return next;
				});
			}
		}
	};

	const handleInboxRemoteAction = async (row: InboxEntry) => {
		if (row.type === "file") {
			startBrowserDownload(localFiles.inboxDownloadUrl(row.name), row.name);
			return;
		}
		if (zippingNames[row.name]) return;
		setZippingNames((prev) => ({...prev, [row.name]: true}));
		try {
			const res = await localFiles.inboxZip({name: row.name});
			if (!pageAliveRef.current) return;
			if (res.code !== 200 || !res.result?.jobId) {
				message.error(res.message || "创建打包任务失败");
				return;
			}
			const jobId = res.result.jobId;
			for (;;) {
				await new Promise((r) => setTimeout(r, ZIP_POLL_MS));
				if (!pageAliveRef.current) return;
				const st = await getZipJob(jobId);
				if (!pageAliveRef.current) return;
				if (st.code !== 200 || !st.result) {
					message.error(st.message || "查询打包状态失败");
					return;
				}
				if (st.result.status === "ready") {
					startBrowserDownload(zipJobFileUrl(jobId), `${row.name}.zip`);
					return;
				}
				if (st.result.status === "error") {
					message.error(st.result.error || "打包失败");
					return;
				}
			}
		} catch (err) {
			if (!pageAliveRef.current) return;
			message.error(err instanceof Error ? err.message : "打包失败");
		} finally {
			if (pageAliveRef.current) {
				setZippingNames((prev) => {
					const next = {...prev};
					delete next[row.name];
					return next;
				});
			}
		}
	};

	return (
		<div className="page-container">
			<Flex vertical gap="middle">
				<Flex align="center" gap="middle">
					<Title level={3} style={{margin: 0}}>
						局域网共享
					</Title>
				</Flex>

				<Flex vertical gap="small">
					<Flex align="center" gap="small">
						<Title level={4} style={{margin: 0}}>
							接收文件
						</Title>
						<Switch
							checked={inboxOn}
							disabled={!inboxAdmin}
							onChange={(checked, e) => void handleInboxSwitch(checked, e)}
						/>
					</Flex>
					{inboxOn ? (
						<>
							<Flex align="center" gap="small" wrap>
								<Button icon={<SettingOutlined />} onClick={() => void openInboxSettings()}>
									设置
								</Button>
								<Popover
									trigger="hover"
									mouseEnterDelay={0.2}
									content={
										<Flex vertical align="center" gap={8} style={{padding: 4, maxWidth: 196}}>
											{inboxStatus?.hasPassword && !inboxSharePassword ? (
												<Flex align="center" justify="center" style={{width: 168, height: 168}}>
													<Spin />
												</Flex>
											) : (
												<QRCode value={receiveQrUrl} size={168} bgColor="#fff" color="#000" />
											)}
											<Text type="secondary" style={{textAlign: "center", margin: 0}}>
												{inboxSharePassword
													? "扫码打开上传页，无需再输入密钥"
													: "扫码打开上传页"}
											</Text>
										</Flex>
									}
								>
									<Button icon={<CopyOutlined />} onClick={copyReceiveUrl}>
										复制上传地址
									</Button>
								</Popover>
								<Button
									icon={<ReloadOutlined />}
									loading={inboxRefreshing}
									onClick={() => void handleInboxRefresh()}
								>
									刷新
								</Button>
							</Flex>
							<Table
								className="lan-inbox-table"
								rowKey="name"
								size="small"
								loading={inboxListLoading}
								dataSource={inboxEntries}
								pagination={false}
								scroll={{y: 360}}
								locale={{emptyText: "暂无文件"}}
								columns={[
								{title: "名称", dataIndex: "name", ellipsis: true},
								{
									title: "类型",
									dataIndex: "type",
									width: 80,
									render: (type: InboxEntry["type"]) => (type === "dir" ? "文件夹" : "文件")
								},
								{
									title: "大小",
									dataIndex: "size",
									width: 100,
									render: (size: number, row: InboxEntry) =>
										row.type === "dir" ? "-" : formatInboxSize(size)
								},
								{
									title: "mtime",
									dataIndex: "mtime",
									width: 180,
									render: (mtime: string) => new Date(mtime).toLocaleString()
								},
								{
									title: "操作",
									width: 160,
									render: (_: unknown, row: InboxEntry) =>
										inboxAdmin ? (
											<Space size="small">
												<Button size="small" onClick={() => void handleInboxReveal(row)}>
													查看
												</Button>
												<Popconfirm
													title={row.type === "dir" ? "确定删除该文件夹？" : "确定删除该文件？"}
													onConfirm={() => void handleInboxDelete(row)}
													disabled={Boolean(deletingNames[row.name])}
												>
													<Button size="small" danger loading={Boolean(deletingNames[row.name])}>
														删除
													</Button>
												</Popconfirm>
											</Space>
										) : (
											<Button
												size="small"
												loading={Boolean(zippingNames[row.name])}
												onClick={() => void handleInboxRemoteAction(row)}
											>
												下载
											</Button>
										)
								}
							]}
						/>
						</>
					) : null}
				</Flex>

				<Alert
					type="info"
					showIcon
					message="按项目配置多个访问文件夹"
					description={
						<Paragraph style={{marginBottom: 0}}>
							新建项目默认不启用，启用后才可访问，关闭后分享链接停止访问。每个项目可挂载多个文件夹；浏览页路径为{" "}
							<Text code>/share/&#123;项目路由&#125;/&#123;文件夹别名&#125;/...</Text>
						</Paragraph>
					}
				/>

				<Flex justify="space-between" align="center">
					<Text type="secondary">已配置 {projects.length} 个项目</Text>
					<Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
						新建项目
					</Button>
				</Flex>

				<Table
					rowKey="id"
					loading={loading}
					dataSource={projects}
					pagination={false}
					locale={{emptyText: "暂无项目，请先新建并配置访问文件夹"}}
					columns={[
						{title: "名称", dataIndex: "name", width: 120},
						{
							title: "访问路由",
							dataIndex: "route",
							width: 140,
							render: (route: string) => <Text code>{route}</Text>
						},
						{
							title: "文件夹",
							dataIndex: "folders",
							render: (folders: LocalFilesProject["folders"]) =>
								folders?.length ? (
									<Flex vertical gap={2}>
										{folders.map((f) => (
											<Text key={f.id} ellipsis style={{maxWidth: 360}}>
												<Text code>{f.alias}</Text> → {f.rootPath}
											</Text>
										))}
									</Flex>
								) : (
									<Text type="secondary">无</Text>
								)
						},
						{
							title: "是否启用",
							width: 120,
							render: (_, row) => (
								<Switch
									aria-label={`启用分享 ${row.name}`}
									checked={row.enabled}
									loading={togglingProjectIds.has(row.id)}
									onChange={(enabled) => void handleToggleProject(row.id, enabled)}
								/>
							)
						},
						{
							title: "操作",
							width: 280,
							render: (_, row) => {
								const sharePath = sharePagePath(row.route);
								return (
									<Space wrap>
										<Button
											size="small"
											icon={<LinkOutlined />}
											href={sharePath}
											disabled={!row.enabled}
											target="_blank"
										>
											打开
										</Button>
										<Popover
											trigger="click"
											open={copyPopoverKey === row.id}
											onOpenChange={(open) => setCopyPopoverKey(open ? row.id : null)}
											content={
												<Space>
													<Button size="small" onClick={() => copyLocalLink(sharePath)}>
														本地
													</Button>
													<Button size="small" onClick={() => void copyLanLink(sharePath)}>
														局域网
													</Button>
												</Space>
											}
										>
											<Button size="small" icon={<CopyOutlined />}>
												复制链接
											</Button>
										</Popover>
										<Button size="small" icon={<EditOutlined />} onClick={() => openEdit(row)}>
											编辑
										</Button>
										<Popconfirm title="确定删除该项目？" onConfirm={() => void handleDelete(row.id)}>
											<Button size="small" danger icon={<DeleteOutlined />}>
												删除
											</Button>
										</Popconfirm>
									</Space>
								);
							}
						}
					]}
				/>
			</Flex>

			<Modal
				title={editing ? "编辑项目" : "新建项目"}
				open={modalOpen}
				onOk={() => void handleSubmit()}
				onCancel={() => setModalOpen(false)}
				okText="保存"
				width={720}
				destroyOnHidden
			>
				<Form form={form} layout="vertical" style={{marginTop: 16}}>
					<Form.Item
						name="name"
						label="项目名称"
						rules={[{required: true, message: "请输入名称"}]}
					>
						<Input placeholder="例如：影音库" maxLength={64} />
					</Form.Item>
					<Form.Item
						name="route"
						label="项目访问路由"
						extra="对应 /share/{路由}"
						rules={[{required: true, message: "请输入访问路由"}, ALIAS_RULE]}
					>
						<Input placeholder="例如：media" maxLength={64} />
					</Form.Item>

					<Form.List
						name="folders"
						rules={[
							{
								validator: async (_, folders) => {
									if (!folders || folders.length < 1) {
										return Promise.reject(new Error("请至少添加一个文件夹"));
									}
								}
							}
						]}
					>
						{(fields, {add, remove}, {errors}) => (
							<Flex vertical gap="small">
								<Flex justify="space-between" align="center">
									<Text strong>访问文件夹</Text>
									<Button
										type="dashed"
										icon={<PlusOutlined />}
										onClick={() => add({name: "", alias: "", rootPath: ""})}
									>
										添加文件夹
									</Button>
								</Flex>
								{fields.map((field, index) => (
									<Card
										key={field.key}
										size="small"
										title={`文件夹 ${index + 1}`}
										extra={
											fields.length > 1 ? (
												<Button
													type="link"
													danger
													size="small"
													onClick={() => remove(field.name)}
												>
													删除
												</Button>
											) : null
										}
									>
										<Form.Item name={[field.name, "id"]} hidden>
											<Input />
										</Form.Item>
										<Form.Item
											name={[field.name, "name"]}
											label="显示名称"
											rules={[{required: true, message: "请输入显示名称"}]}
										>
											<Input placeholder="例如：电影" maxLength={64} />
										</Form.Item>
										<Form.Item
											name={[field.name, "alias"]}
											label="文件夹别名"
											extra="用在网址里的英文段，例如 /share/media/movies；显示名称可随便起，别名建议固定"
											rules={[{required: true, message: "请输入别名"}, ALIAS_RULE]}
										>
											<Input placeholder="例如：movies" maxLength={64} />
										</Form.Item>
										<Form.Item label="目录路径" required>
											<Space.Compact style={{width: "100%"}}>
												<Form.Item
													name={[field.name, "rootPath"]}
													noStyle
													rules={[{required: true, message: "请选择或输入目录"}]}
												>
													<Input placeholder="例如：U:\Movies" />
												</Form.Item>
												<Button
													icon={<FolderOpenOutlined />}
													onClick={() => openPicker(index)}
												>
													选择目录
												</Button>
											</Space.Compact>
										</Form.Item>
									</Card>
								))}
								<Form.ErrorList errors={errors} />
							</Flex>
						)}
					</Form.List>
				</Form>
			</Modal>

			<Modal
				title="接收设置"
				open={settingsOpen}
				onOk={() => void handleInboxSettingsSubmit()}
				onCancel={() => setSettingsOpen(false)}
				okText="保存"
				cancelText={inboxAdmin ? "取消" : "关闭"}
				footer={
					inboxAdmin
						? undefined
						: (
								<Button onClick={() => setSettingsOpen(false)}>关闭</Button>
							)
				}
				destroyOnHidden
			>
				<Flex vertical gap="middle" style={{marginTop: 8}}>
					<div>
						<Text>存储目录</Text>
						<Space.Compact style={{width: "100%", marginTop: 8}}>
							<Input
								value={inboxStoragePath}
								onChange={(e) => setInboxStoragePath(e.target.value)}
								placeholder="例如：U:\\Inbox"
								disabled={!inboxAdmin}
							/>
							<Button icon={<FolderOpenOutlined />} onClick={openInboxPicker} disabled={!inboxAdmin}>
								选择目录
							</Button>
						</Space.Compact>
					</div>
					<div>
						<Text>上传密码</Text>
						<Input.Password
							style={{marginTop: 8}}
							value={inboxPassword}
							onChange={(e) => {
								if (!inboxAdmin) return;
								setInboxPassword(e.target.value);
							}}
							readOnly={!inboxAdmin}
							placeholder={
								inboxAdmin
									? inboxPasswordLoaded
										? "不修改则留空"
										: inboxStatus?.hasPassword
											? "已设置，重新填写后可回显"
											: "可选"
									: inboxPassword
										? undefined
										: "未设置"
							}
							disabled={inboxAdmin && clearPassword}
							visibilityToggle
						/>
						{inboxAdmin && inboxStatus?.hasPassword && !inboxPasswordLoaded && !clearPassword ? (
							<Text type="secondary" style={{display: "block", marginTop: 8}}>
								已设置密码，旧值无法还原，重新保存一次后即可回显
							</Text>
						) : null}
					</div>
					{inboxAdmin ? (
						<Checkbox
							checked={clearPassword}
							onChange={(e) => setClearPassword(e.target.checked)}
						>
							清除密码
						</Checkbox>
					) : null}
				</Flex>
			</Modal>

			<Modal
				title={pickerMode === "inbox" ? "选择存储目录" : "选择访问目录"}
				open={pickerOpen}
				onCancel={() => {
					setPickerOpen(false);
					setPickerFolderIndex(null);
				}}
				onOk={confirmPick}
				okText="选择当前目录"
				okButtonProps={{disabled: !browse || browse.path === ""}}
				width={560}
				destroyOnHidden
			>
				<Flex vertical gap="small">
					<Text type="secondary">浏览的是运行服务的这台电脑上的目录</Text>
					<Flex align="center" gap="small" wrap>
						<Button
							size="small"
							icon={<UpOutlined />}
							disabled={browse?.parent === null || pickerLoading}
							onClick={() =>
								void loadBrowse(browse?.parent === "" ? undefined : browse?.parent || undefined)
							}
						>
							上级
						</Button>
						<Text code style={{wordBreak: "break-all"}}>
							{browse?.path || "（选择盘符）"}
						</Text>
					</Flex>
					<Spin spinning={pickerLoading}>
						<List
							size="small"
							bordered
							style={{maxHeight: 360, overflow: "auto"}}
							locale={{emptyText: "没有子目录"}}
							dataSource={browse?.entries || []}
							renderItem={(item) => (
								<List.Item
									style={{cursor: "pointer"}}
									onClick={() => void loadBrowse(item.path)}
								>
									<Flex align="center" gap={8}>
										<FolderOutlined style={{color: "#faad14"}} />
										<Text>{item.name}</Text>
									</Flex>
								</List.Item>
							)}
						/>
					</Spin>
				</Flex>
			</Modal>
		</div>
	);
}
