import {useCallback, useEffect, useRef, useState} from "react";
import {Link} from "react-router-dom";
import {
	Alert,
	Button,
	Card,
	Flex,
	Form,
	Input,
	InputNumber,
	List,
	Modal,
	Popconfirm,
	Select,
	Space,
	Spin,
	Switch,
	Tag,
	Typography,
	message
} from "antd";
import {
	ArrowLeftOutlined,
	DeleteOutlined,
	EditOutlined,
	LockOutlined,
	PlusOutlined,
	ReloadOutlined,
	SettingOutlined
} from "@ant-design/icons";
import redis, {saveUnlockToken} from "../http/redis.ts";
import StringEditor from "../components/redis/StringEditor.tsx";
import HashEditor from "../components/redis/HashEditor.tsx";
import ListEditor from "../components/redis/ListEditor.tsx";
import SetEditor from "../components/redis/SetEditor.tsx";
import ZSetEditor from "../components/redis/ZSetEditor.tsx";

const {Title, Text} = Typography;

function getDetailValue(detail: RedisTool.KeyDetail): unknown {
	switch (detail.type) {
		case "string":
			return detail.value;
		case "hash":
			return detail.value;
		case "list":
			return detail.value;
		case "set":
			return detail.value;
		case "zset":
			return detail.value;
	}
}

export default function RedisPage() {
	const [status, setStatus] = useState<RedisTool.ConfigStatus | null>(null);
	const [loading, setLoading] = useState(true);
	const [connections, setConnections] = useState<RedisTool.Connection[]>([]);
	const [activeId, setActiveId] = useState("");
	const [pattern, setPattern] = useState("*");
	const [cursor, setCursor] = useState("0");
	const [keys, setKeys] = useState<string[]>([]);
	const [hasMore, setHasMore] = useState(false);
	const [selectedKey, setSelectedKey] = useState("");
	const [keyDetail, setKeyDetail] = useState<RedisTool.KeyDetail | null>(null);
	const [detailLoading, setDetailLoading] = useState(false);
	const [scanLoading, setScanLoading] = useState(false);
	const keysScrollRef = useRef<HTMLDivElement>(null);

	const [unlockOpen, setUnlockOpen] = useState(false);
	const [unlockPwd, setUnlockPwd] = useState("");
	const [connModalOpen, setConnModalOpen] = useState(false);
	const [editingConn, setEditingConn] = useState<RedisTool.Connection | null>(null);
	const [keyModalOpen, setKeyModalOpen] = useState(false);
	const [securityOpen, setSecurityOpen] = useState(false);
	const [ttlEdit, setTtlEdit] = useState<number | null>(null);
	const [keyExpired, setKeyExpired] = useState(false);
	const [valueRefreshing, setValueRefreshing] = useState(false);

	const [connForm] = Form.useForm<RedisTool.ConnectionInput>();
	const [keyForm] = Form.useForm<{ key: string; type: RedisTool.KeyType; value: string; ttl?: number }>();
	const [secForm] = Form.useForm<{ masterPassword: string; confirmPassword: string; currentPassword?: string }>();

	const refreshStatus = useCallback(async () => {
		const res = await redis.getConfigStatus();
		if (res.code === 200 && res.result) {
			setStatus(res.result);
			setConnections(res.result.connections);
			if (!activeId && res.result.connections.length) {
				setActiveId(res.result.connections[0].id);
			}
			if (res.result.masterPasswordEnabled && !res.result.unlocked) {
				setUnlockOpen(true);
			}
		}
	}, [activeId]);

	useEffect(() => {
		refreshStatus().finally(() => setLoading(false));
	}, [refreshStatus]);

	const handleUnlock = async () => {
		const res = await redis.unlock(unlockPwd);
		if (res.code === 200 && res.result) {
			saveUnlockToken(res.result.token);
			message.success("已解锁");
			setUnlockOpen(false);
			setUnlockPwd("");
			await refreshStatus();
		} else message.error(res.message);
	};

	const openConnModal = (conn?: RedisTool.Connection) => {
		setEditingConn(conn || null);
		connForm.setFieldsValue(conn ? {
			name: conn.name,
			host: conn.host,
			port: conn.port,
			db: conn.db,
			username: conn.username,
			tls: conn.tls,
			password: ""
		} : {name: "", host: "127.0.0.1", port: 6379, db: 0, username: "", tls: false});
		setConnModalOpen(true);
	};

	const saveConnection = async () => {
		const values = await connForm.validateFields();
		const res = editingConn
			? await redis.updateConnection(editingConn.id, values)
			: await redis.createConnection(values);
		if (res.code === 200) {
			message.success("已保存");
			setConnModalOpen(false);
			await refreshStatus();
			if (res.result) setActiveId(res.result.id);
		} else message.error(res.message);
	};

	const testConnForm = async () => {
		const values = await connForm.validateFields();
		const res = editingConn
			? await redis.testConnection(editingConn.id)
			: await redis.testEphemeralConnection(values);
		if (res.code === 200) message.success("连接成功");
		else message.error(res.message);
	};

	const removeConnection = async (id: string) => {
		const res = await redis.deleteConnection(id);
		if (res.code === 200) {
			message.success("已删除");
			if (activeId === id) setActiveId("");
			await refreshStatus();
		} else message.error(res.message);
	};

	const runScan = useCallback(async (reset = true, appendCursor?: string) => {
		if (!activeId) return;
		setScanLoading(true);
		try {
			const res = await redis.scanKeys(activeId, {
				pattern: pattern || "*",
				cursor: reset ? "0" : (appendCursor ?? "0"),
				count: 50
			});
			if (res.code === 200 && res.result) {
				if (reset) setKeys(res.result.keys);
				else setKeys((prev) => [...prev, ...res.result!.keys]);
				setCursor(res.result.cursor);
				setHasMore(res.result.hasMore);
			} else message.error(res.message);
		} finally {
			setScanLoading(false);
		}
	}, [activeId, pattern]);

	const loadMoreKeys = useCallback(() => {
		if (!hasMore || scanLoading || !activeId) return;
		void runScan(false, cursor);
	}, [hasMore, scanLoading, activeId, cursor, runScan]);

	const handleKeysScroll = useCallback(() => {
		const el = keysScrollRef.current;
		if (!el) return;
		const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		if (distanceToBottom <= 80) loadMoreKeys();
	}, [loadMoreKeys]);

	// 列表高度不足一屏时继续加载，直到可滚动或无更多数据
	useEffect(() => {
		if (!hasMore || scanLoading) return;
		const el = keysScrollRef.current;
		if (!el) return;
		if (el.scrollHeight <= el.clientHeight + 1) loadMoreKeys();
	}, [keys.length, hasMore, scanLoading, loadMoreKeys]);

	useEffect(() => {
		if (loading || !activeId) return;
		if (status?.masterPasswordEnabled && !status.unlocked) return;
		setSelectedKey("");
		setKeyDetail(null);
		void runScan(true);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- 仅连接切换/解锁后自动扫描
	}, [activeId, loading, status?.masterPasswordEnabled, status?.unlocked]);

	const resolveTtlForSave = useCallback((): number | undefined => {
		if (ttlEdit === null || ttlEdit < 0) return undefined;
		return Math.floor(ttlEdit);
	}, [ttlEdit]);

	const recreateKey = useCallback(async (value: unknown, ttl?: number) => {
		if (!activeId || !selectedKey || !keyDetail) return false;
		const res = await redis.createKey(activeId, {
			key: selectedKey,
			type: keyDetail.type,
			value,
			ttl
		});
		if (res.code === 200) {
			setKeyExpired(false);
			message.success("Key 已重新创建");
			return true;
		}
		message.error(res.message);
		return false;
	}, [activeId, selectedKey, keyDetail]);

	const refreshTtlOnly = useCallback(async () => {
		if (!activeId || !selectedKey || keyExpired) return;
		const res = await redis.getKeyTtl(activeId, selectedKey);
		if (res.code !== 200 || !res.result) return;
		if (!res.result.exists) {
			setKeyExpired(true);
			return;
		}
		const ttl = res.result.ttl;
		setKeyDetail((prev) => (prev && prev.key === selectedKey ? {...prev, ttl} : prev));
	}, [activeId, selectedKey, keyExpired]);

	const loadDetail = useCallback(async (key: string) => {
		if (!activeId) return;
		setSelectedKey(key);
		setKeyExpired(false);
		setDetailLoading(true);
		try {
			const res = await redis.getKeyDetail(activeId, key);
			if (res.code === 200 && res.result) {
				setKeyDetail(res.result);
				setTtlEdit(null);
			} else if (res.code === 404) {
				setKeyExpired(true);
			} else {
				message.error(res.message);
			}
		} finally {
			setDetailLoading(false);
		}
	}, [activeId]);

	const refreshValue = useCallback(async () => {
		if (!activeId || !selectedKey) return;
		setValueRefreshing(true);
		try {
			const res = await redis.getKeyDetail(activeId, selectedKey);
			if (res.code === 200 && res.result) {
				setKeyExpired(false);
				setKeyDetail(res.result);
				setTtlEdit(null);
				message.success("值已刷新");
			} else if (res.code === 404) {
				setKeyExpired(true);
				message.warning("Key 已过期，预览为过期前数据");
			} else {
				message.error(res.message);
			}
		} finally {
			setValueRefreshing(false);
		}
	}, [activeId, selectedKey]);

	useEffect(() => {
		if (!activeId || !selectedKey || !keyDetail || keyExpired) return;
		if (keyDetail.ttl <= 0) return;

		void refreshTtlOnly();
		const timer = setInterval(() => void refreshTtlOnly(), 5000);
		return () => clearInterval(timer);
	}, [activeId, selectedKey, keyDetail?.key, keyDetail?.ttl, keyExpired, refreshTtlOnly]);

	const saveTtl = async () => {
		if (!activeId || !selectedKey || !keyDetail) return;
		const ttl = resolveTtlForSave();
		if (keyExpired) {
			if (await recreateKey(getDetailValue(keyDetail), ttl)) {
				setTtlEdit(null);
				await refreshTtlOnly();
			}
			return;
		}
		const res = await redis.updateKeyTtl(activeId, {key: selectedKey, ttl: ttl ?? 0});
		if (res.code === 200) {
			message.success(ttl !== undefined ? "TTL 已更新" : "已设为永不过期");
			setTtlEdit(null);
			await refreshTtlOnly();
		} else message.error(res.message);
	};

	const createKey = async () => {
		const values = await keyForm.validateFields();
		if (!activeId) return;
		let parsed: unknown = values.value;
		if (values.type === "hash" || values.type === "set" || values.type === "list" || values.type === "zset") {
			try {
				parsed = JSON.parse(values.value || (values.type === "hash" ? "{}" : "[]"));
			} catch {
				message.error("初始值必须是合法 JSON");
				return;
			}
		}
		const res = await redis.createKey(activeId, {
			key: values.key,
			type: values.type,
			value: parsed,
			ttl: values.ttl
		});
		if (res.code === 200) {
			message.success("Key 已创建");
			setKeyModalOpen(false);
			keyForm.resetFields();
			runScan(true);
		} else message.error(res.message);
	};

	const deleteCurrentKey = async () => {
		if (!activeId || !selectedKey) return;
		const res = await redis.deleteKey(activeId, selectedKey);
		if (res.code === 200) {
			message.success("已删除");
			setSelectedKey("");
			setKeyDetail(null);
			setKeyExpired(false);
			runScan(true);
		} else message.error(res.message);
	};

	const saveString = async (value: string) => {
		if (!activeId || !selectedKey || !keyDetail) return;
		if (keyExpired) {
			await recreateKey(value, resolveTtlForSave());
			return;
		}
		const res = await redis.updateKey(activeId, {key: selectedKey, value});
		if (res.code === 200) {
			message.success("已保存");
			if (keyDetail.type === "string") {
				setKeyDetail({...keyDetail, value});
			}
		} else message.error(res.message);
	};

	if (loading) {
		return <Flex justify="center" style={{padding: 48}}><Spin size="large" /></Flex>;
	}

	if (status && !status.encryptionConfigured) {
		return (
			<div style={{padding: 24, maxWidth: 720, margin: "0 auto"}}>
				<Alert type="error" message="未配置 CONFIG_ENCRYPTION_KEY" description={status.message} />
			</div>
		);
	}

	return (
		<div className="redis-page">
			<Flex justify="space-between" align="center" className="redis-page-header">
				<Space>
					<Link to="/"><Button icon={<ArrowLeftOutlined />}>返回</Button></Link>
					<Title level={4} style={{margin: 0}}>Redis 管理</Title>
				</Space>
				<Space>
					<Button icon={<SettingOutlined />} onClick={() => setSecurityOpen(true)}>安全设置</Button>
					<Button icon={<LockOutlined />} onClick={async () => {
						await redis.lock();
						setUnlockOpen(true);
						await refreshStatus();
					}}>锁定</Button>
				</Space>
			</Flex>

			<Flex gap={12} className="redis-page-body">
				{/* 左栏：连接 */}
				<Card
					title="连接"
					size="small"
					className="redis-panel-card"
					styles={{body: {display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden"}}}
				>
					<Button type="dashed" block icon={<PlusOutlined />} onClick={() => openConnModal()} style={{marginBottom: 8}}>
						新建连接
					</Button>
					<div className="redis-panel-scroll">
					<List
						size="small"
						dataSource={connections}
						renderItem={(item) => (
							<List.Item
								style={{
									cursor: "pointer",
									background: item.id === activeId ? "rgba(22,119,255,0.15)" : undefined,
									borderRadius: 6,
									padding: "8px 8px"
								}}
								onClick={() => setActiveId(item.id)}
								actions={[
									<Button key="e" type="text" size="small" icon={<EditOutlined />} onClick={(e) => {
										e.stopPropagation();
										openConnModal(item);
									}} />,
									<Popconfirm key="d" title="删除连接?" onConfirm={() => removeConnection(item.id)}>
										<Button type="text" size="small" danger icon={<DeleteOutlined />} onClick={(e) => e.stopPropagation()} />
									</Popconfirm>
								]}
							>
								<Text strong>{item.name}</Text>
								<br />
								<Text type="secondary" style={{fontSize: 12}}>{item.host}:{item.port}/{item.db}</Text>
							</List.Item>
						)}
					/>
					</div>
				</Card>

				{/* 中栏：Keys */}
				<Card
					title="Keys"
					size="small"
					className="redis-panel-card redis-keys-card"
					styles={{body: {display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden"}}}
				>
					<Space.Compact style={{width: "100%", marginBottom: 4}}>
						<Input
							placeholder="包含: session  前缀: user:*  全部: *"
							value={pattern}
							onChange={(e) => setPattern(e.target.value)}
							onPressEnter={() => runScan(true)}
						/>
						<Button icon={<ReloadOutlined />} loading={scanLoading} onClick={() => runScan(true)}>扫描</Button>
					</Space.Compact>
					<Text type="secondary" style={{fontSize: 12, marginBottom: 8, display: "block"}}>
						glob 通配符：* 任意长度，? 单字符。非正则；输入 s 即匹配含 s 的 key
					</Text>
					<Button block style={{marginBottom: 8}} onClick={() => {
						keyForm.resetFields();
						keyForm.setFieldsValue({type: "string", value: ""});
						setKeyModalOpen(true);
					}}>新建 Key</Button>
					<div
						ref={keysScrollRef}
						className="redis-panel-scroll redis-keys-scroll"
						onScroll={handleKeysScroll}
					>
						<List
							size="small"
							dataSource={keys}
							renderItem={(k) => (
								<List.Item
									style={{
										cursor: "pointer",
										background: k === selectedKey ? "rgba(22,119,255,0.15)" : undefined
									}}
									onClick={() => loadDetail(k)}
								>
									<Text ellipsis style={{maxWidth: 240}}>{k}</Text>
								</List.Item>
							)}
						/>
						{scanLoading && keys.length > 0 && (
							<Flex justify="center" style={{padding: 8}}>
								<Spin size="small" />
							</Flex>
						)}
						{!hasMore && keys.length > 0 && (
							<Text type="secondary" style={{display: "block", textAlign: "center", padding: "8px 0", fontSize: 12}}>
								已加载全部
							</Text>
						)}
					</div>
				</Card>

				{/* 右栏：值编辑 */}
				<Card
					title={selectedKey || "值编辑"}
					size="small"
					className="redis-panel-card flex-1"
					styles={{body: {display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden"}}}
					extra={selectedKey && (
						<Popconfirm title={`删除 ${selectedKey}?`} onConfirm={deleteCurrentKey}>
							<Button danger size="small">删除 Key</Button>
						</Popconfirm>
					)}
				>
					<div className="redis-panel-scroll">
					{!activeId && <Text type="secondary">请选择连接</Text>}
					{activeId && !selectedKey && <Text type="secondary">请选择 Key</Text>}
					{detailLoading && <Spin />}
					{keyDetail && !detailLoading && (
						<Space orientation="vertical" style={{width: "100%"}} size="middle">
							{keyExpired && (
								<Alert
									type="warning"
									showIcon
									message="Key 已过期"
									description="Redis 中该 Key 已被删除，当前为过期前预览。更新 TTL 或保存将按预览数据重新创建；TTL 留空表示永不过期。"
									action={
										keyDetail.type !== "string" ? (
											<Button
												size="small"
												type="primary"
												onClick={() => recreateKey(getDetailValue(keyDetail), resolveTtlForSave())}
											>
												按预览重建 Key
											</Button>
										) : undefined
									}
								/>
							)}
							<Space wrap>
								<Tag color="blue">{keyDetail.type}</Tag>
								{keyExpired && <Tag color="error">已过期</Tag>}
								{!keyExpired && keyDetail.ttl > 0 && (
									<Tag color="orange">剩余 {keyDetail.ttl}s</Tag>
								)}
								{!keyExpired && keyDetail.ttl === -1 && <Tag>永不过期</Tag>}
								<Text type="secondary">设置 TTL (秒):</Text>
								<InputNumber
									min={0}
									value={ttlEdit !== null && ttlEdit >= 0 ? ttlEdit : undefined}
									placeholder="留空=永不过期"
									onChange={(v) => setTtlEdit(v == null ? null : v)}
									style={{width: 140}}
								/>
								<Button size="small" onClick={saveTtl}>更新 TTL</Button>
								<Button
									size="small"
									icon={<ReloadOutlined />}
									loading={valueRefreshing}
									onClick={refreshValue}
								>
									刷新值
								</Button>
							</Space>
							{keyDetail.type === "string" && (
								<StringEditor
									key={keyExpired ? `${keyDetail.key}-expired` : `${keyDetail.key}-${keyDetail.value.length}`}
									value={keyDetail.value}
									encoding={keyDetail.encoding}
									onSave={saveString}
								/>
							)}
							{keyDetail.type === "hash" && (
								<HashEditor
									connectionId={activeId}
									redisKey={selectedKey}
									value={keyDetail.value}
									readOnly={keyExpired}
									onRefresh={refreshValue}
								/>
							)}
							{keyDetail.type === "list" && (
								<ListEditor
									connectionId={activeId}
									redisKey={selectedKey}
									value={keyDetail.value}
									readOnly={keyExpired}
									onRefresh={refreshValue}
								/>
							)}
							{keyDetail.type === "set" && (
								<SetEditor
									connectionId={activeId}
									redisKey={selectedKey}
									value={keyDetail.value}
									readOnly={keyExpired}
									onRefresh={refreshValue}
								/>
							)}
							{keyDetail.type === "zset" && (
								<ZSetEditor
									connectionId={activeId}
									redisKey={selectedKey}
									value={keyDetail.value}
									readOnly={keyExpired}
									onRefresh={refreshValue}
								/>
							)}
						</Space>
					)}
					</div>
				</Card>
			</Flex>

			<Modal title="解锁主密码" open={unlockOpen} onOk={handleUnlock} onCancel={() => setUnlockOpen(false)} okText="解锁">
				<Input.Password value={unlockPwd} onChange={(e) => setUnlockPwd(e.target.value)} placeholder="主密码" />
			</Modal>

			<Modal title={editingConn ? "编辑连接" : "新建连接"} open={connModalOpen} onCancel={() => setConnModalOpen(false)}
				footer={[
					<Button key="test" onClick={testConnForm}>测试连接</Button>,
					<Button key="cancel" onClick={() => setConnModalOpen(false)}>取消</Button>,
					<Button key="ok" type="primary" onClick={saveConnection}>保存</Button>
				]}>
				<Form form={connForm} layout="vertical">
					<Form.Item name="name" label="名称" rules={[{required: true}]}><Input /></Form.Item>
					<Form.Item name="host" label="Host" rules={[{required: true}]}><Input /></Form.Item>
					<Form.Item name="port" label="Port" rules={[{required: true}]}><InputNumber style={{width: "100%"}} /></Form.Item>
					<Form.Item name="db" label="DB"><InputNumber min={0} style={{width: "100%"}} /></Form.Item>
					<Form.Item name="username" label="Username"><Input /></Form.Item>
					<Form.Item name="password" label="Password" extra={editingConn ? "留空则不修改" : undefined}><Input.Password /></Form.Item>
					<Form.Item name="tls" label="TLS" valuePropName="checked"><Switch /></Form.Item>
				</Form>
			</Modal>

			<Modal title="新建 Key" open={keyModalOpen} onOk={createKey} onCancel={() => setKeyModalOpen(false)}>
				<Form form={keyForm} layout="vertical">
					<Form.Item name="key" label="Key" rules={[{required: true}]}><Input /></Form.Item>
					<Form.Item name="type" label="类型" rules={[{required: true}]}>
						<Select options={[
							{value: "string", label: "string"},
							{value: "hash", label: "hash"},
							{value: "list", label: "list"},
							{value: "set", label: "set"},
							{value: "zset", label: "zset"}
						]} />
					</Form.Item>
					<Form.Item name="value" label="初始值 (string 为文本，其他为 JSON)"><Input.TextArea rows={4} /></Form.Item>
					<Form.Item name="ttl" label="TTL (秒)"><InputNumber min={0} style={{width: "100%"}} /></Form.Item>
				</Form>
			</Modal>

			<Modal title="安全设置" open={securityOpen} onCancel={() => setSecurityOpen(false)} footer={null}>
				<Form form={secForm} layout="vertical" onFinish={async (v) => {
					const res = await redis.setMasterPassword(v.masterPassword, v.confirmPassword);
					if (res.code === 200) {
						message.success("主密码已设置");
						setSecurityOpen(false);
						await refreshStatus();
					} else message.error(res.message);
				}}>
					<Form.Item name="masterPassword" label="主密码" rules={[{required: true, min: 6}]}><Input.Password /></Form.Item>
					<Form.Item name="confirmPassword" label="确认主密码" rules={[{required: true}]}><Input.Password /></Form.Item>
					<Button type="primary" htmlType="submit">设置主密码</Button>
				</Form>
				{status?.masterPasswordEnabled && (
					<Form layout="vertical" style={{marginTop: 16}} onFinish={async (v) => {
						const res = await redis.removeMasterPassword(v.currentPassword);
						if (res.code === 200) {
							message.success("已关闭主密码");
							await refreshStatus();
						} else message.error(res.message);
					}}>
						<Form.Item name="currentPassword" label="当前主密码" rules={[{required: true}]}><Input.Password /></Form.Item>
						<Button danger htmlType="submit">关闭主密码</Button>
					</Form>
				)}
			</Modal>
		</div>
	);
}
