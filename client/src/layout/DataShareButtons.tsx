import {saveDownload} from "../utils/saveDownload.ts";
import {useState} from "react";
import {
	Button,
	Checkbox,
	Flex,
	Form,
	Input,
	Modal,
	Radio,
	Table,
	Tooltip,
	Upload,
	message,
} from "antd";
import {ExportOutlined, ImportOutlined, UploadOutlined} from "@ant-design/icons";
import type {UploadFile} from "antd/es/upload/interface";
import dataShare, {
	type ShareAction,
	type ShareCategory,
	type ShareDecision,
	type ShareEnvelope,
	type SharePreviewItem,
} from "../http/dataShare.ts";
import {isVaultLockedMessage} from "../utils/vaultLocked.ts";

const CATEGORY_OPTIONS: {label: string; value: ShareCategory}[] = [
	{label: "JSON 编辑器", value: "json"},
	{label: "快速 SQL", value: "sql"},
	{label: "Redis 连接", value: "redis"},
	{label: "COS 连接", value: "cos"},
	{label: "MySQL 连接", value: "mysql"},
];

const CATEGORY_LABEL: Record<ShareCategory, string> = {
	json: "JSON 编辑器",
	sql: "快速 SQL",
	redis: "Redis 连接",
	cos: "COS 连接",
	mysql: "MySQL 连接",
};

const CONFLICT_ACTIONS: {label: string; value: Exclude<ShareAction, "create">}[] = [
	{label: "跳过", value: "skip"},
	{label: "覆盖", value: "overwrite"},
	{label: "改名", value: "rename"},
];

const SHARE_KEY_MIN_LEN = 6;

function showShareError(res: {message?: string; vaultLocked?: boolean}, fallback: string) {
	if (res.vaultLocked || isVaultLockedMessage(res.message || fallback)) return;
	message.error(res.message || fallback);
}

type ExportForm = {
	categories: ShareCategory[];
	shareKey: string;
	confirmShareKey: string;
};

function rowKey(item: SharePreviewItem) {
	return `${item.kind}:${item.sourceId}`;
}

function downloadNtshare(envelope: ShareEnvelope) {
	const blob = new Blob([JSON.stringify(envelope)], {type: "application/json;charset=utf-8"});
	return saveDownload(blob, "node-tools.ntshare");
}

export function DataShareButtons({collapsed}: {collapsed: boolean}) {
	const [exportOpen, setExportOpen] = useState(false);
	const [importOpen, setImportOpen] = useState(false);
	const [exportSubmitting, setExportSubmitting] = useState(false);
	const [importSubmitting, setImportSubmitting] = useState(false);
	const [importStep, setImportStep] = useState<1 | 2>(1);
	const [envelope, setEnvelope] = useState<ShareEnvelope | null>(null);
	const [fileList, setFileList] = useState<UploadFile[]>([]);
	const [previewItems, setPreviewItems] = useState<SharePreviewItem[]>([]);
	const [actions, setActions] = useState<Record<string, ShareAction>>({});
	const [commonSuffix, setCommonSuffix] = useState("");
	const [importShareKey, setImportShareKey] = useState("");

	const [exportForm] = Form.useForm<ExportForm>();
	const exportCategories = Form.useWatch("categories", exportForm);
	const [importForm] = Form.useForm<{shareKey: string}>();

	const closeExport = () => {
		setExportOpen(false);
		exportForm.resetFields();
	};

	const closeImport = () => {
		setImportOpen(false);
		setImportStep(1);
		setEnvelope(null);
		setFileList([]);
		setPreviewItems([]);
		setActions({});
		setCommonSuffix("");
		setImportShareKey("");
		importForm.resetFields();
	};

	const handleExport = async () => {
		try {
			const values = await exportForm.validateFields();
			setExportSubmitting(true);
			try {
				const res = await dataShare.exportShare({
					categories: values.categories,
					shareKey: values.shareKey,
					confirmShareKey: values.confirmShareKey,
				});
				if (res.code === 200 && res.result) {
					const status = await downloadNtshare(res.result);
					if (status === "failed") return;
					if (status === "browser") message.success("已导出");
					closeExport();
				} else {
					showShareError(res, "导出失败");
				}
			} finally {
				setExportSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const handlePreview = async () => {
		try {
			const {shareKey} = await importForm.validateFields();
			if (!envelope) {
				message.error("请选择分享文件");
				return;
			}
			setImportSubmitting(true);
			try {
				const res = await dataShare.previewShare({envelope, shareKey});
				if (res.code === 200 && res.result) {
					const items = res.result.items;
					const next: Record<string, ShareAction> = {};
					for (const item of items) {
						next[rowKey(item)] = item.conflict ? "skip" : "create";
					}
					setPreviewItems(items);
					setActions(next);
					setImportShareKey(shareKey);
					setImportStep(2);
				} else {
					showShareError(res, "预览失败");
				}
			} finally {
				setImportSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const applySuffixToRenames = () => {
		setActions((prev) => {
			const next = {...prev};
			for (const item of previewItems) {
				if (item.conflict) next[rowKey(item)] = "rename";
			}
			return next;
		});
	};

	const handleCommit = async () => {
		if (!envelope) return;
		const decisions: ShareDecision[] = [];
		for (const item of previewItems) {
			const action = actions[rowKey(item)] ?? (item.conflict ? "skip" : "create");
			if (action === "rename") {
				if (!commonSuffix.trim()) {
					message.error("请填写改名后缀");
					return;
				}
				decisions.push({kind: item.kind, sourceId: item.sourceId, action, suffix: commonSuffix});
			} else {
				decisions.push({kind: item.kind, sourceId: item.sourceId, action});
			}
		}
		setImportSubmitting(true);
		try {
			const res = await dataShare.commitShare({
				envelope,
				shareKey: importShareKey,
				decisions,
			});
			if (res.code === 200) {
				message.success("导入成功");
				closeImport();
			} else {
				showShareError(res, "导入失败");
			}
		} finally {
			setImportSubmitting(false);
		}
	};

	const triggers = collapsed ? (
		<Flex className="app-sider-share" vertical>
			<Tooltip title="导出" placement="right">
				<Button
					type="text"
					aria-label="导出"
					icon={<ExportOutlined />}
					onClick={() => setExportOpen(true)}
				/>
			</Tooltip>
			<Tooltip title="导入" placement="right">
				<Button
					type="text"
					aria-label="导入"
					icon={<ImportOutlined />}
					onClick={() => setImportOpen(true)}
				/>
			</Tooltip>
		</Flex>
	) : (
		<Flex className="app-sider-share">
			<Button block={false} icon={<ExportOutlined />} onClick={() => setExportOpen(true)}>
				导出
			</Button>
			<Button block={false} icon={<ImportOutlined />} onClick={() => setImportOpen(true)}>
				导入
			</Button>
		</Flex>
	);

	return (
		<>
			{triggers}

			<Modal
				title="导出"
				open={exportOpen}
				onCancel={closeExport}
				onOk={() => void handleExport()}
				okText="导出"
				cancelText="取消"
				confirmLoading={exportSubmitting}
				destroyOnHidden
			>
				<Form form={exportForm} layout="vertical">
					<Form.Item
						name="categories"
						label="类别"
						extra={exportCategories?.includes("mysql")
							? "备份会包含 MySQL 密码和已保存的 SSH 密码或私钥。请妥善保管文件和分享密钥。"
							: undefined}
						rules={[{required: true, type: "array", min: 1, message: "请至少选择一个类别"}]}
					>
						<Checkbox.Group options={CATEGORY_OPTIONS} />
					</Form.Item>
					<Form.Item
						name="shareKey"
						label="分享密钥"
						rules={[{required: true, min: SHARE_KEY_MIN_LEN, message: `密钥长度不能少于 ${SHARE_KEY_MIN_LEN} 位`}]}
					>
						<Input.Password placeholder={`至少 ${SHARE_KEY_MIN_LEN} 位`} />
					</Form.Item>
					<Form.Item
						name="confirmShareKey"
						label="确认分享密钥"
						dependencies={["shareKey"]}
						rules={[
							{required: true, message: "请再次输入分享密钥"},
							({getFieldValue}) => ({
								validator(_, value) {
									if (!value || getFieldValue("shareKey") === value) return Promise.resolve();
									return Promise.reject(new Error("两次输入的分享密钥不一致"));
								},
							}),
						]}
					>
						<Input.Password />
					</Form.Item>
				</Form>
			</Modal>

			<Modal
				title="导入"
				open={importOpen}
				onCancel={closeImport}
				width={importStep === 2 ? 800 : 520}
				destroyOnHidden
				footer={
					importStep === 1
						? [
								<Button key="cancel" onClick={closeImport}>
									取消
								</Button>,
								<Button key="next" type="primary" loading={importSubmitting} onClick={() => void handlePreview()}>
									下一步
								</Button>,
							]
						: [
								<Button key="back" onClick={() => setImportStep(1)}>
									上一步
								</Button>,
								<Button key="cancel" onClick={closeImport}>
									取消
								</Button>,
								<Button key="ok" type="primary" loading={importSubmitting} onClick={() => void handleCommit()}>
									提交
								</Button>,
							]
				}
			>
				{importStep === 1 ? (
					<Form form={importForm} layout="vertical">
						<Form.Item label="分享文件" required>
							<Upload
								accept=".ntshare,application/json"
								maxCount={1}
								fileList={fileList}
								beforeUpload={(file) => {
									void file.text().then((text) => {
										try {
											setEnvelope(JSON.parse(text) as ShareEnvelope);
											setFileList([file]);
										} catch {
											message.error("无法解析分享文件");
											setEnvelope(null);
											setFileList([]);
										}
									});
									return false;
								}}
								onRemove={() => {
									setEnvelope(null);
									setFileList([]);
								}}
							>
								<Button icon={<UploadOutlined />}>选择文件</Button>
							</Upload>
						</Form.Item>
						<Form.Item
							name="shareKey"
							label="分享密钥"
							rules={[{required: true, min: SHARE_KEY_MIN_LEN, message: `密钥长度不能少于 ${SHARE_KEY_MIN_LEN} 位`}]}
						>
							<Input.Password placeholder={`至少 ${SHARE_KEY_MIN_LEN} 位`} />
						</Form.Item>
					</Form>
				) : (
					<Flex vertical gap={12}>
						<Flex gap={8}>
							<Input
								placeholder="公共后缀"
								value={commonSuffix}
								onChange={(e) => setCommonSuffix(e.target.value)}
							/>
							<Button onClick={applySuffixToRenames}>应用到所有改名</Button>
						</Flex>
						<Table
							size="small"
							rowKey={rowKey}
							pagination={false}
							scroll={{y: 360}}
							dataSource={previewItems}
							columns={[
								{title: "名称", dataIndex: "name", ellipsis: true},
								{
									title: "类别",
									dataIndex: "kind",
									width: 120,
									render: (kind: ShareCategory) => CATEGORY_LABEL[kind],
								},
								{
									title: "冲突否",
									dataIndex: "conflict",
									width: 80,
									render: (conflict: boolean) => (conflict ? "是" : "否"),
								},
								{
									title: "操作",
									width: 240,
									render: (_: unknown, item: SharePreviewItem) =>
										item.conflict ? (
											<Radio.Group
												size="small"
												value={actions[rowKey(item)]}
												options={CONFLICT_ACTIONS}
												onChange={(e) =>
													setActions((prev) => ({...prev, [rowKey(item)]: e.target.value}))
												}
											/>
										) : (
											"新建"
										),
								},
							]}
						/>
					</Flex>
				)}
			</Modal>
		</>
	);
}
