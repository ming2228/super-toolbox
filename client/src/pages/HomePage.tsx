import {useEffect, useState} from "react";
import {
	Button,
	Card,
	Flex,
	Form,
	Input,
	InputNumber,
	Modal,
	Popconfirm,
	Select,
	Space,
	Typography,
	message,
} from "antd";
import {Link} from "react-router-dom";
import {
	CodeOutlined,
	CloudOutlined,
	CloudSyncOutlined,
	FontSizeOutlined,
	DatabaseOutlined,
	EditOutlined,
	SwapOutlined,
	ShareAltOutlined,
	FileTextOutlined,
} from "@ant-design/icons";
import vault, {type VaultIdleUnit, type VaultStatus} from "../http/vault.ts";

const {Title, Text} = Typography;

const menuItems = [
	{
		path: "/json-tools",
		title: "字符串工具",
		description: "JSON 格式化、Base64 编解码、时间戳转换",
		icon: CodeOutlined,
	},
	{
		path: "/json-editor",
		title: "JSON 编辑器",
		description: "树形/文本双模式编辑，导入导出，IndexedDB 持久化",
		icon: EditOutlined,
	},
	{
		path: "/tencent-cos",
		title: "腾讯 COS",
		description: "腾讯云对象存储管理，文件上传、列表、删除",
		icon: CloudOutlined,
	},
	{
		path: "/iconfont",
		title: "SVG → Iconfont",
		description: "SVG 转 iconfont；中文文字转 path 版 SVG（opentype.js）",
		icon: FontSizeOutlined,
	},
	{
		path: "/redis",
		title: "Redis 管理",
		description: "Redis 连接管理，五种数据类型增删改查",
		icon: DatabaseOutlined,
	},
	{
		path: "/code-convert",
		title: "代码转换",
		description: "Java 源码转换为 TypeScript 声明文件（.d.ts）",
		icon: SwapOutlined,
	},
	{
		path: "/db-migrate",
		title: "数据库迁移",
		description: "MySQL 架构与表数据迁移，支持按表筛选与后台进度",
		icon: CloudSyncOutlined,
	},
	{
		path: "/lan-share",
		title: "局域网共享",
		description: "按项目配置本地目录与访问路由，供局域网浏览与视频播放",
		icon: ShareAltOutlined,
	},
	{
		path: "/document-viewer",
		title: "文档阅读",
		description: "PDF / DOCX / DOC 本地预览（DOC 走服务端转换）",
		icon: FileTextOutlined,
	},
];

const idleUnitOptions = [
	{value: "minutes" as const, label: "分钟"},
	{value: "hours" as const, label: "小时"},
];

type KeyModal = "set" | "unlock" | "manage" | null;
type ManageStep = "oldKey" | "choose" | "modify";

export default function HomePage() {
	const [status, setStatus] = useState<VaultStatus | null>(null);
	const [keyModal, setKeyModal] = useState<KeyModal>(null);
	const [submitting, setSubmitting] = useState(false);
	const [manageStep, setManageStep] = useState<ManageStep>("oldKey");
	const [manageOldKey, setManageOldKey] = useState("");

	const [setForm] = Form.useForm<{
		key: string;
		confirmKey: string;
		idleTimeout: number;
		idleUnit: VaultIdleUnit;
		hint?: string;
	}>();
	const [unlockForm] = Form.useForm<{
		key: string;
		idleTimeout: number;
		idleUnit: VaultIdleUnit;
	}>();
	const [manageOldForm] = Form.useForm<{oldKey: string}>();
	const [modifyForm] = Form.useForm<{newKey: string; confirmNewKey: string; hint?: string}>();

	const refreshStatus = async () => {
		try {
			const res = await vault.getStatus();
			if (res.code === 200 && res.result) {
				setStatus(res.result);
			} else {
				message.error(res.message || "无法获取密钥状态");
			}
		} catch {
			message.error("无法获取密钥状态");
		}
	};

	useEffect(() => {
		void refreshStatus();
	}, []);

	const buttonLabel =
		status?.userKeyEnabled && !status.unlocked ? "输入密钥" : "设置密钥";

	const openKeyModal = () => {
		if (!status) return;
		if (!status.userKeyEnabled) {
			setForm.setFieldsValue({idleTimeout: 30, idleUnit: "minutes"});
			setKeyModal("set");
			return;
		}
		if (!status.unlocked) {
			unlockForm.setFieldsValue({idleTimeout: 30, idleUnit: "minutes"});
			setKeyModal("unlock");
			return;
		}
		setManageStep("oldKey");
		setManageOldKey("");
		manageOldForm.resetFields();
		modifyForm.resetFields();
		setKeyModal("manage");
	};

	const closeKeyModal = () => {
		setKeyModal(null);
		setManageStep("oldKey");
		setManageOldKey("");
		setForm.resetFields();
		unlockForm.resetFields();
		manageOldForm.resetFields();
		modifyForm.resetFields();
	};

	const handleSetKey = async () => {
		try {
			const values = await setForm.validateFields();
			setSubmitting(true);
			try {
				const res = await vault.setKey(values);
				if (res.code === 200) {
					message.success("密钥已设置");
					closeKeyModal();
					await refreshStatus();
				} else {
					message.error(res.message || "设置失败");
				}
			} finally {
				setSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const handleUnlock = async () => {
		try {
			const values = await unlockForm.validateFields();
			setSubmitting(true);
			try {
				const res = await vault.unlock(values);
				if (res.code === 200) {
					message.success("已解锁");
					closeKeyModal();
					await refreshStatus();
				} else {
					message.error(res.message || "密钥不正确");
					await refreshStatus();
				}
			} finally {
				setSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const handleWipeReset = async () => {
		setSubmitting(true);
		try {
			const res = await vault.wipeReset();
			if (res.code === 200) {
				message.success("已重置为设备默认加密");
				closeKeyModal();
				await refreshStatus();
			} else {
				message.error(res.message || "重置失败");
				await refreshStatus();
			}
		} finally {
			setSubmitting(false);
		}
	};

	const handleManageOldKeyNext = async () => {
		try {
			const {oldKey} = await manageOldForm.validateFields();
			setSubmitting(true);
			try {
				const res = await vault.verifyKey({key: oldKey});
				if (res.code === 200) {
					setManageOldKey(oldKey);
					setManageStep("choose");
					await refreshStatus();
				} else {
					message.error(res.message || "密钥不正确");
					await refreshStatus();
				}
			} finally {
				setSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const handleModifyKey = async () => {
		try {
			const values = await modifyForm.validateFields();
			setSubmitting(true);
			try {
				const res = await vault.modifyKey({
					oldKey: manageOldKey,
					newKey: values.newKey,
					confirmNewKey: values.confirmNewKey,
					hint: values.hint ?? "",
				});
				if (res.code === 200) {
					message.success("密钥已修改");
					closeKeyModal();
					await refreshStatus();
				} else {
					message.error(res.message || "修改失败");
					if (res.message?.includes("不正确")) {
						setManageStep("oldKey");
						setManageOldKey("");
						manageOldForm.resetFields();
					}
				}
			} finally {
				setSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const handleResetToDefault = async () => {
		setSubmitting(true);
		try {
			const res = await vault.resetToDefault({oldKey: manageOldKey});
			if (res.code === 200) {
				message.success("已重置为设备默认加密，加密信息已清空");
				closeKeyModal();
				await refreshStatus();
			} else {
				message.error(res.message || "重置失败");
				if (res.message?.includes("不正确")) {
					setManageStep("oldKey");
					setManageOldKey("");
					manageOldForm.resetFields();
				}
			}
		} finally {
			setSubmitting(false);
		}
	};

	const showWipe = (status?.failCount ?? 0) >= 3;

	return (
		<div className="home-page">
			<header className="home-page-header">
				<div>
					<Title level={2} style={{margin: 0}}>
						Node Tools
					</Title>
					<Text type="secondary">工具集</Text>
				</div>
				<Button type="primary" onClick={openKeyModal} disabled={!status}>
					{buttonLabel}
				</Button>
			</header>

			<div className="home-page-grid-scroll">
				<div className="home-page-grid">
					{menuItems.map((item) => (
						<Link to={item.path} key={item.path} style={{textDecoration: "none"}}>
							<Card hoverable>
								<Flex align="center" gap="middle">
									<item.icon style={{fontSize: 32, color: "#1677ff"}} />
									<Flex vertical gap={4}>
										<Text strong style={{fontSize: 16}}>
											{item.title}
										</Text>
										<Text type="secondary">{item.description}</Text>
									</Flex>
								</Flex>
							</Card>
						</Link>
					))}
				</div>
			</div>

			<Modal
				title="设置密钥"
				open={keyModal === "set"}
				onCancel={closeKeyModal}
				onOk={() => void handleSetKey()}
				okText="确认"
				cancelText="取消"
				confirmLoading={submitting}
				destroyOnHidden
			>
				<Form form={setForm} layout="vertical" initialValues={{idleTimeout: 30, idleUnit: "minutes"}}>
					<Form.Item name="key" label="密钥" rules={[{required: true, min: 6, message: "密钥长度不能少于 6 位"}]}>
						<Input.Password placeholder="至少 6 位" />
					</Form.Item>
					<Form.Item
						name="confirmKey"
						label="确认密钥"
						dependencies={["key"]}
						rules={[
							{required: true, message: "请再次输入密钥"},
							({getFieldValue}) => ({
								validator(_, value) {
									if (!value || getFieldValue("key") === value) return Promise.resolve();
									return Promise.reject(new Error("两次输入的密钥不一致"));
								},
							}),
						]}
					>
						<Input.Password />
					</Form.Item>
					<Form.Item
						name="hint"
						label="密钥提示"
						extra="可选。提示会明文保存，请勿写入完整密钥。"
						rules={[{max: 64, message: "最多 64 个字符"}]}
					>
						<Input placeholder="例如：宠物名+年份" maxLength={64} allowClear />
					</Form.Item>
					<Form.Item label="不活跃超时">
						<Space.Compact style={{width: "100%"}}>
							<Form.Item
								name="idleTimeout"
								noStyle
								rules={[{required: true, type: "number", min: 1, message: "至少为 1"}]}
							>
								<InputNumber min={1} style={{width: "60%"}} />
							</Form.Item>
							<Form.Item name="idleUnit" noStyle rules={[{required: true}]}>
								<Select options={idleUnitOptions} style={{width: "40%"}} />
							</Form.Item>
						</Space.Compact>
					</Form.Item>
				</Form>
			</Modal>

			<Modal
				title="输入密钥"
				open={keyModal === "unlock"}
				onCancel={closeKeyModal}
				footer={[
					...(showWipe
						? [
								<Popconfirm
									key="wipe"
									title="确认重置密钥？"
									description="重置后将删除全部已保存的加密账号密码等凭据，并恢复为设备默认加密。此操作不可恢复。若仍记得密钥，可取消后继续尝试输入。"
									okText="确认重置"
									cancelText="取消"
									okButtonProps={{danger: true}}
									onConfirm={() => void handleWipeReset()}
								>
									<Button danger loading={submitting}>
										重置密钥
									</Button>
								</Popconfirm>,
							]
						: []),
					<Button key="cancel" onClick={closeKeyModal}>
						取消
					</Button>,
					<Button key="ok" type="primary" loading={submitting} onClick={() => void handleUnlock()}>
						解锁
					</Button>,
				]}
				destroyOnHidden
			>
				<Form form={unlockForm} layout="vertical" initialValues={{idleTimeout: 30, idleUnit: "minutes"}}>
					{status?.keyHint ? (
						<Text type="secondary" style={{display: "block", marginBottom: 12}}>
							提示：{status.keyHint}
						</Text>
					) : null}
					<Form.Item name="key" label="密钥" rules={[{required: true, message: "请输入密钥"}]}>
						<Input.Password />
					</Form.Item>
					<Form.Item label="不活跃超时">
						<Space.Compact style={{width: "100%"}}>
							<Form.Item
								name="idleTimeout"
								noStyle
								rules={[{required: true, type: "number", min: 1, message: "至少为 1"}]}
							>
								<InputNumber min={1} style={{width: "60%"}} />
							</Form.Item>
							<Form.Item name="idleUnit" noStyle rules={[{required: true}]}>
								<Select options={idleUnitOptions} style={{width: "40%"}} />
							</Form.Item>
						</Space.Compact>
					</Form.Item>
				</Form>
			</Modal>

			<Modal
				title="设置密钥"
				open={keyModal === "manage"}
				onCancel={closeKeyModal}
				footer={
					manageStep === "oldKey"
						? [
								...(showWipe
									? [
											<Popconfirm
												key="wipe"
												title="确认重置密钥？"
												description="重置后将删除全部已保存的加密账号密码等凭据，并恢复为设备默认加密。此操作不可恢复。若仍记得密钥，可取消后继续尝试输入。"
												okText="确认重置"
												cancelText="取消"
												okButtonProps={{danger: true}}
												onConfirm={() => void handleWipeReset()}
											>
												<Button danger loading={submitting}>
													重置密钥
												</Button>
											</Popconfirm>,
										]
									: []),
								<Button key="cancel" onClick={closeKeyModal}>
									取消
								</Button>,
								<Button key="next" type="primary" loading={submitting} onClick={() => void handleManageOldKeyNext()}>
									下一步
								</Button>,
							]
						: manageStep === "choose"
							? [
									<Button key="back" onClick={() => setManageStep("oldKey")}>
										返回
									</Button>,
									<Button key="cancel" onClick={closeKeyModal}>
										取消
									</Button>,
								]
							: [
									<Button key="back" onClick={() => setManageStep("choose")}>
										返回
									</Button>,
									<Button key="cancel" onClick={closeKeyModal}>
										取消
									</Button>,
									<Button key="ok" type="primary" loading={submitting} onClick={() => void handleModifyKey()}>
										确认修改
									</Button>,
								]
				}
				destroyOnHidden
			>
				{manageStep === "oldKey" && (
					<Form form={manageOldForm} layout="vertical">
						<Form.Item name="oldKey" label="原密钥" rules={[{required: true, message: "请输入原密钥"}]}>
							<Input.Password />
						</Form.Item>
						<Text type="secondary">验证原密钥后可修改密钥或重置为默认（重置将清空已存加密信息）。</Text>
					</Form>
				)}
				{manageStep === "choose" && (
					<Flex vertical gap="middle">
						<Text type="secondary">请选择操作</Text>
						<Button
							type="primary"
							block
							onClick={() => {
								modifyForm.setFieldsValue({hint: status?.keyHint ?? ""});
								setManageStep("modify");
							}}
						>
							修改密钥
						</Button>
						<Popconfirm
							title="确认重置密钥？"
							description="重置后将删除全部已保存的加密账号密码等凭据，并恢复为设备默认加密。此操作不可恢复。"
							okText="确认重置"
							cancelText="取消"
							okButtonProps={{danger: true}}
							onConfirm={() => void handleResetToDefault()}
						>
							<Button block danger loading={submitting}>
								重置密钥
							</Button>
						</Popconfirm>
					</Flex>
				)}
				{manageStep === "modify" && (
					<Form form={modifyForm} layout="vertical">
						<Form.Item
							name="newKey"
							label="新密钥"
							rules={[{required: true, min: 6, message: "密钥长度不能少于 6 位"}]}
						>
							<Input.Password placeholder="至少 6 位" />
						</Form.Item>
						<Form.Item
							name="confirmNewKey"
							label="确认新密钥"
							dependencies={["newKey"]}
							rules={[
								{required: true, message: "请再次输入新密钥"},
								({getFieldValue}) => ({
									validator(_, value) {
										if (!value || getFieldValue("newKey") === value) return Promise.resolve();
										return Promise.reject(new Error("两次输入的新密钥不一致"));
									},
								}),
							]}
						>
							<Input.Password />
						</Form.Item>
						<Form.Item
							name="hint"
							label="密钥提示"
							extra="可选。提示会明文保存，请勿写入完整密钥。留空并提交将清除提示。"
							rules={[{max: 64, message: "最多 64 个字符"}]}
						>
							<Input placeholder="例如：宠物名+年份" maxLength={64} allowClear />
						</Form.Item>
					</Form>
				)}
			</Modal>
		</div>
	);
}
