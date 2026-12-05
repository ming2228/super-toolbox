import {useEffect, useState} from "react";
import {Alert, App, Button, Checkbox, Flex, Form, Input, InputNumber, Modal, Select, Space, Tabs} from "antd";
import type {MysqlProfile, MysqlSettings, MysqlSsh} from "../../../shared/databaseManager.ts";
import manager, {type ConnectionInput} from "../http/databaseManager.ts";

type FormValues = {name: string; host: string; port: number; user: string; password?: string;
	clearPassword?: boolean; tls?: boolean; ca?: string; serverPublicKey?: string;
	sshEnabled?: boolean; ssh: MysqlSsh; sshSecret?: string; settings: MysqlSettings};

const defaultSsh: MysqlSsh = {host: "", port: 22, user: "", fingerprint: "", auth: "password"};

export default function DatabaseConnectionModal({profile, onClose, onSaved}: {
	profile: MysqlProfile | null;
	onClose: () => void;
	onSaved: (value: MysqlProfile) => void;
}) {
	const {message} = App.useApp();
	const [form] = Form.useForm<FormValues>();
	const [tab, setTab] = useState("general");
	const [busy, setBusy] = useState<"test" | "save">();
	const [saveError, setSaveError] = useState("");
	const [databases, setDatabases] = useState<string[]>([]);
	const [schemaSearch, setSchemaSearch] = useState("");
	const [selection, setSelection] = useState<string[] | null>(profile?.settings?.databases ?? null);
	const tls = Form.useWatch("tls", form);
	const sshEnabled = Form.useWatch("sshEnabled", form);
	const sshAuth = Form.useWatch(["ssh", "auth"], form);
	const schemaNames = [...new Set([...databases, ...(selection ?? [])])];
	const search = schemaSearch.trim().toLowerCase();
	const matchedNames = schemaNames.filter((name) => name.toLowerCase().includes(search));
	const checkedNames = new Set(selection ?? schemaNames);
	const checkedCount = matchedNames.filter((name) => checkedNames.has(name)).length;
	const allMatchedChecked = matchedNames.length > 0 && checkedCount === matchedNames.length;

	const toggleSchemas = (names: string[], checked: boolean) => {
		setSelection((current) => {
			// Keep the stored "all databases" setting when the complete list is selected.
			if (checked && !search && names.length === schemaNames.length) return null;
			const next = new Set(current ?? schemaNames);
			for (const name of names) {
				if (checked) next.add(name);
				else next.delete(name);
			}
			return [...next];
		});
	};

	useEffect(() => {
		if (tab !== "schemas" || databases.length || !profile) return;
		let active = true;
		void manager.databases(profile.id).then((response) => {
			if (active && response.success) setDatabases(response.result.databases);
		});
		return () => {active = false;};
	}, [tab, profile, databases.length]);

	const run = async (operation: "test" | "save") => {
		try {
			const names = operation === "test" ? ["host", "port", "user", "password", "tls", "ca", "serverPublicKey", "ssh", "sshSecret"] : undefined;
			await form.validateFields(names, {recursive: true});
		} catch (error) {
			const fields = (error as {errorFields?: {name: string[]}[]}).errorFields;
			setTab(fields?.some((field) => ["ssh", "sshSecret", "ca", "serverPublicKey"].includes(field.name[0] ?? "")) ? "transport" : "general");
			return;
		}
		const values = form.getFieldsValue(true);
		const input: ConnectionInput = {
			name: values.name, host: values.host, port: values.port, user: values.user,
			password: values.clearPassword ? "" : values.password || (profile ? undefined : ""),
			transport: {tls: Boolean(values.tls), ca: values.tls ? values.ca ?? "" : "", serverPublicKey: values.serverPublicKey ?? "",
				ssh: values.sshEnabled ? values.ssh : undefined},
			sshSecret: values.sshEnabled ? values.sshSecret || undefined : undefined,
			settings: {...values.settings, databases: selection}
		};
		setBusy(operation);
		setSaveError("");
		try {
			if (operation === "test") {
				const result = await manager.test({...input, id: profile?.id});
				if (result.success) {
					setDatabases(result.result.databases);
					void message.success(`连接成功 · MySQL ${result.result.version}`);
				} else void message.error(result.message);
			} else {
				const result = await (profile ? manager.update(profile.id, input) : manager.create(input));
				if (result.success) onSaved(result.result);
				else setSaveError(result.message);
			}
		} finally {
			setBusy(undefined);
		}
	};
	const general = <>
		<Form.Item name="name" label="连接名称" rules={[{required: true, whitespace: true}]}><Input maxLength={255} /></Form.Item>
		<Form.Item label="主机" required htmlFor="mysqlConnection_host">
			<div className="database-connection-address">
				<Form.Item name="host" noStyle rules={[{required: true, whitespace: true, message: "请输入主机"}]}>
					<Input maxLength={255} />
				</Form.Item>
				<Form.Item name="port" noStyle rules={[{required: true, type: "integer", min: 1, max: 65535, message: "端口须为 1 到 65535 的整数"}]}>
					<InputNumber min={1} max={65535} controls={false} placeholder="端口" aria-label="端口" />
				</Form.Item>
			</div>
		</Form.Item>
		<Form.Item name="user" label="用户" rules={[{required: true, whitespace: true}]}><Input maxLength={128} /></Form.Item>
		<Form.Item name="password" label="密码">
			<Input.Password autoComplete="new-password" maxLength={1024} placeholder={profile ? "留空保留原密码" : undefined} />
		</Form.Item>
		{profile && <Form.Item name="clearPassword" valuePropName="checked"><Checkbox>使用空密码</Checkbox></Form.Item>}
	</>;
	const options = <>
		<Form.Item name={["settings", "readOnly"]} valuePropName="checked"><Checkbox>只读模式</Checkbox></Form.Item>
		<Form.Item name={["settings", "transaction"]} label="事务控制">
			<Select options={[{value: "auto", label: "自动提交"}, {value: "manual", label: "手动提交"}]} />
		</Form.Item>
		<Form.Item name={["settings", "switchSchema"]} label="切换架构"
			extra="自动时从左侧新建的查询继承所在数据库。查询标签创建后可在右上角手动切换。">
			<Select options={[{value: "auto", label: "自动"}, {value: "manual", label: "手动"}, {value: "disabled", label: "禁用"}]} />
		</Form.Item>
	</>;
	const transport = <>
		<Form.Item name="sshEnabled" valuePropName="checked"><Checkbox>使用 SSH 隧道</Checkbox></Form.Item>
		{sshEnabled && <>
			<Form.Item label="主机" required htmlFor="mysqlConnection_ssh_host">
				<div className="database-connection-address">
					<Form.Item name={["ssh", "host"]} noStyle rules={[{required: true, whitespace: true, message: "请输入 SSH 主机"}]}>
						<Input maxLength={255} />
					</Form.Item>
					<Form.Item name={["ssh", "port"]} noStyle rules={[{required: true, type: "integer", min: 1, max: 65535, message: "SSH 端口须为 1 到 65535 的整数"}]}>
						<InputNumber min={1} max={65535} controls={false} placeholder="端口" aria-label="SSH 端口" />
					</Form.Item>
				</div>
			</Form.Item>
			<Form.Item name={["ssh", "user"]} label="SSH 用户" rules={[{required: true, whitespace: true}]}><Input maxLength={128} /></Form.Item>
			<Form.Item name={["ssh", "fingerprint"]} label="SSH 主机指纹" rules={[{required: true, pattern: /^SHA256:[a-zA-Z0-9+/]{43}$/}]}>
				<Input placeholder="SHA256:…" />
			</Form.Item>
			<Form.Item name={["ssh", "auth"]} label="SSH 认证">
				<Select options={[{value: "password", label: "密码"}, {value: "key", label: "私钥"}]}
					onChange={() => form.setFieldValue("sshSecret", undefined)} />
			</Form.Item>
			<Form.Item name="sshSecret" label={sshAuth === "key" ? "SSH 私钥" : "SSH 密码"}
				rules={[{required: profile?.transport?.ssh?.auth !== sshAuth, whitespace: true}]}>
				{sshAuth === "key" ? <Input.TextArea autoComplete="off" rows={3} placeholder="粘贴无口令的私钥，已有私钥可留空" />
					: <Input.Password autoComplete="new-password" placeholder="已有密码可留空" />}
			</Form.Item>
		</>}
		<Form.Item name="tls" valuePropName="checked"><Checkbox>启用 MySQL TLS</Checkbox></Form.Item>
		{tls ? <Form.Item name="ca" label="CA 证书 PEM"><Input.TextArea rows={3} maxLength={24_000} placeholder="留空使用系统信任的证书" /></Form.Item>
			: <Form.Item name="serverPublicKey" label="服务器 RSA 公钥 PEM">
				<Input.TextArea rows={2} maxLength={8000} placeholder="MySQL 8 无 TLS 时可使用已验证的公钥" />
			</Form.Item>}
	</>;
	const schemas = <Flex vertical gap={10}>
		<Flex align="center" gap={8}>
			<Checkbox checked={allMatchedChecked} indeterminate={checkedCount > 0 && !allMatchedChecked} disabled={!matchedNames.length}
				aria-label={search ? "全选搜索结果" : "全选架构"} title={search ? "全选搜索结果" : "全选架构"}
				onChange={(event) => toggleSchemas(matchedNames, event.target.checked)} />
			<Input allowClear aria-label="搜索架构" placeholder="搜索数据库" value={schemaSearch} onChange={(event) => setSchemaSearch(event.target.value)} />
		</Flex>
		<div className="database-schema-checklist">
			{matchedNames.map((name) => <Checkbox key={name} checked={checkedNames.has(name)}
				onChange={(event) => toggleSchemas([name], event.target.checked)}>{name}</Checkbox>)}
			{!schemaNames.length ? <span>测试连接后可选择数据库。</span> : !matchedNames.length && <span>没有匹配的数据库。</span>}
		</div>
	</Flex>;
	return (
		<Modal open width={640} title={profile ? "编辑 MySQL 连接" : "新建 MySQL 连接"} onCancel={onClose}
			closable={!busy} maskClosable={!busy} keyboard={!busy}
			footer={<Flex justify="space-between" gap={8} wrap>
				<Button disabled={Boolean(busy)} loading={busy === "test"} onClick={() => void run("test")}>测试连接</Button>
				<Space>
					<Button disabled={Boolean(busy)} onClick={onClose}>取消</Button>
					<Button type="primary" disabled={Boolean(busy)} loading={busy === "save"} onClick={() => void run("save")}>保存</Button>
				</Space>
			</Flex>}>
			<Form form={form} name="mysqlConnection" className="database-connection-form" layout="horizontal"
				labelAlign="left" labelWrap labelCol={{flex: "112px"}} wrapperCol={{flex: "1"}} disabled={Boolean(busy)} initialValues={{
				name: profile?.name, host: profile?.host ?? "127.0.0.1", port: profile?.port ?? 3306, user: profile?.user,
				tls: profile?.transport?.tls ?? false, ca: profile?.transport?.ca, serverPublicKey: profile?.transport?.serverPublicKey,
				sshEnabled: Boolean(profile?.transport?.ssh), ssh: profile?.transport?.ssh ?? defaultSsh,
				settings: {readOnly: false, transaction: "auto", switchSchema: "auto", ...profile?.settings}
			}}>
				<Tabs activeKey={tab} onChange={setTab} items={[
					{key: "general", label: "常规", children: general, forceRender: true},
					{key: "options", label: "选项", children: options, forceRender: true},
					{key: "transport", label: "SSH / SSL", children: transport, forceRender: true},
					{key: "schemas", label: "架构", children: schemas}
				]} />
			</Form>
			{saveError && <Alert showIcon type="error" title={saveError} />}
		</Modal>
	);
}
