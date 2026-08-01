import {useCallback, useEffect, useState} from "react";
import {Link} from "react-router-dom";
import {
	Alert,
	Button,
	Card,
	Flex,
	Form,
	Input,
	List,
	Modal,
	Popconfirm,
	Popover,
	Space,
	Spin,
	Table,
	Typography,
	message
} from "antd";
import {
	ArrowLeftOutlined,
	CopyOutlined,
	DeleteOutlined,
	EditOutlined,
	FolderOpenOutlined,
	FolderOutlined,
	LinkOutlined,
	PlusOutlined,
	UpOutlined
} from "@ant-design/icons";
import localFiles, {
	type HostFsBrowseResult,
	type LocalFilesProject,
	type LocalFilesProjectInput,
	sharePagePath
} from "../http/localFiles.ts";

function buildShareUrl(host: string, sharePath: string): string {
	const {protocol, port} = window.location;
	const portPart = port ? `:${port}` : "";
	return `${protocol}//${host}${portPart}${sharePath}`;
}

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
	const [projects, setProjects] = useState<LocalFilesProject[]>([]);
	const [loading, setLoading] = useState(false);
	const [modalOpen, setModalOpen] = useState(false);
	const [editing, setEditing] = useState<LocalFilesProject | null>(null);
	const [form] = Form.useForm<ProjectFormValues>();

	const [pickerOpen, setPickerOpen] = useState(false);
	const [pickerLoading, setPickerLoading] = useState(false);
	const [pickerFolderIndex, setPickerFolderIndex] = useState<number | null>(null);
	const [browse, setBrowse] = useState<HostFsBrowseResult | null>(null);
	const [lanAddresses, setLanAddresses] = useState<string[]>([]);
	const [copyPopoverKey, setCopyPopoverKey] = useState<string | null>(null);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const res = await localFiles.listProjects();
			if (res.code === 200 && res.result) {
				setProjects(res.result);
			} else {
				message.error(res.message || "加载失败");
			}
		} catch {
			message.error("请求失败");
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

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
		setPickerFolderIndex(index);
		setPickerOpen(true);
		void loadBrowse(current || undefined);
	};

	const confirmPick = () => {
		if (!browse || browse.path === "") {
			message.warning("请进入具体目录后再选择（不能选盘符根列表）");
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
			message.success(editing ? "已更新" : "已创建");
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

	const copyText = async (text: string) => {
		try {
			await navigator.clipboard.writeText(text);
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

	return (
		<div className="page-container">
			<Flex vertical gap="middle" style={{maxWidth: 960, margin: "0 auto", padding: "24px 16px"}}>
				<Flex align="center" gap="middle">
					<Link to="/">
						<Button icon={<ArrowLeftOutlined />}>首页</Button>
					</Link>
					<Title level={3} style={{margin: 0}}>
						局域网共享
					</Title>
				</Flex>

				<Alert
					type="info"
					showIcon
					message="按项目配置多个访问文件夹"
					description={
						<Paragraph style={{marginBottom: 0}}>
							未创建项目时，任何文件都不可访问。每个项目可挂载多个文件夹；浏览页路径为{" "}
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
				title="选择访问目录"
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
