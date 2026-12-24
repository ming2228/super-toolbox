import {ChangeSummary, ShareResourceTree, useConnections} from "./ShareResourceTree";
import {roleChanges, type Change} from "./shareChanges";
import {newPasswordRule} from "../utils/accountPassword.ts";
import {usesLocalService} from "../http/serviceContext.ts";
import {useState} from "react";
import {Alert, Checkbox, Flex, Form, Input, Modal, Radio, Select, Tabs, Typography} from "antd";
import type {Account, ProjectLevel, Role, RoleItem, Snapshot, ResourceShare} from "../http/accounts";
import {canGrant, grantOptions, grantRequest, initialGrant, newGrantItem, type GrantFields, userOptions} from "./accountOptions";
import {TOOL_MENU_ITEMS} from "../layout/toolMenu";

export type Editor =
	| {action: "create" | "password"}
	| {action: "move" | "resetPassword"; user: Account}
	| {action: "saveRole"; role?: Role}
	| {action: "grant"; user?: Account; role?: Role};

const titles = {
	create: "创建直属下级", password: "设置我的密码", move: "调整上级", resetPassword: "重置密码",
	saveRole: "角色模板", grant: "功能授权"
};
const featureNames = new Map(TOOL_MENU_ITEMS.map(item => [item.path.slice(1), item.title]));
featureNames.set("server-settings", "服务端设置");
export const featureTitle = (feature: string) => featureNames.get(feature) ?? feature;

export const projectLevels = {query: "查询权限", full: "完整权限"};

function FeaturePicker({me, value = [], onChange}: {
	me: Account;
	value?: RoleItem[];
	onChange?: (items: RoleItem[]) => void;
}) {
	const available = grantOptions(me);
	const features = [...new Set([...available, ...value.map(item => item.feature)])];
	if (!features.length) return <Typography.Text type="secondary">你还没有可转授的功能。</Typography.Text>;
	return <Flex vertical gap={8}>
		{features.map(feature => {
			const selected = value.find(item => item.feature === feature);
			const allowed = available.includes(feature);
			const update = (item?: RoleItem) => {
				const next = value.filter(item => item.feature !== feature);
				if (item) next.push(item);
				onChange?.(next);
			};
			return <Flex key={feature} wrap gap={8} align="center" style={{minHeight: 34}}>
				<Checkbox checked={!!selected} disabled={!allowed && !selected}
					onChange={e => update(e.target.checked ? newGrantItem(feature) : undefined)}>
					{featureTitle(feature)}{!allowed && "（已失效）"}
				</Checkbox>
				{feature === "project-runner" && <Select<ProjectLevel> aria-label="项目运行权限等级" style={{width: 128}}
					disabled={!selected || !allowed} value={selected?.level ?? "query"}
					options={[{value: "query", label: projectLevels.query},
						{value: "full", label: projectLevels.full, disabled: me.delegableProjectLevel !== "full"}]}
					onChange={level => selected && update({...selected, level})} />}
				<Checkbox style={{marginLeft: "auto"}} aria-label={featureTitle(feature) + "可转授权"}
					checked={!!selected?.delegate} disabled={!selected || !allowed}
					onChange={e => selected && update({...selected, delegate: e.target.checked})}>可转授权</Checkbox>
			</Flex>;
		})}
		{value.some(item => item.feature === "project-runner") &&
			<Alert type="warning" showIcon title="项目运行权限覆盖所有当前和未来的信任项目。"
				description="查询权限可查看配置、日志、源码和调试现场，也可查看和下载 JDK 与 Maven。完整权限还可管理和删除工具、修改配置、执行代码和控制共享实例。持有相应 MCP 密钥的客户端也可访问授权项目，请仅授权给可信账号。" />}
	</Flex>;
}

type Fields = GrantFields & {
	username: string;
	password: string;
	currentPassword?: string;
	parentId: string;
	name: string;
};

function RoleTree({me, roleId, sent, changes, onChange}: {
	me: Account; roleId?: string; sent: ResourceShare[]; changes: Change[]; onChange: (next: Change[]) => void;
}) {
	const lists = useConnections(me.features);
	return <ShareResourceTree {...lists} sent={sent} recipients={[{roleId}]}
		changes={changes} onChange={onChange} />;
}

export default function AccountEditor({snapshot, editor, me, accounts, roles, busy, onSave, onClose}: {
	snapshot: Snapshot;
	editor: Editor;
	me: Account;
	accounts: Map<string, Account>;
	roles: Role[];
	busy: boolean;
	onSave: (body: Record<string, unknown>) => void;
	onClose: () => void;
}) {
	const {action} = editor;
	const [form] = Form.useForm<Fields>();
	const scope = Form.useWatch("scope", form);
	const [clear, setClear] = useState(false);
	const root = usesLocalService() && me.id === "root";
	const role = "role" in editor ? editor.role : undefined;
	const target = "user" in editor ? editor.user : undefined;
	const defaults = initialGrant(target?.id, role?.id);
	const kind = Form.useWatch("kind", form) ?? defaults.kind;
	const [changes, setChanges] = useState<Change[]>([]);
	const [tab, setTab] = useState("features");
	const sent = (snapshot.shares ?? []).filter(s => role && s.by === me.id && s.roleId === role.id);
	const picker = <Form.Item name="items" label="选择功能" rules={[
		{required: action === "grant", type: "array", message: "至少选择一项功能"},
		{validator: (_, items: RoleItem[]) => canGrant(me, items) ? Promise.resolve()
			: Promise.reject(new Error("所选权限超出可转授范围，请降低等级或取消选择"))}
	]}>
		<FeaturePicker me={me} />
	</Form.Item>;
	const choices = userOptions(accounts, me.id, action === "move" ? editor.user : undefined);

	function submit(values: Fields) {
		const {username, password, currentPassword, parentId, name, items} = values;
		switch (editor.action) {
			case "password": return onSave({action, currentPassword: currentPassword ?? "", password: clear ? "" : password});
			case "resetPassword": return onSave({action, id: editor.user.id, password});
			case "create": return onSave({action, username, password});
			case "move": return onSave({action, id: editor.user.id, parentId});
			case "saveRole": return onSave({action, id: role?.id, name, items, changes: roleChanges(changes)});
			case "grant": return onSave(grantRequest(values));
		}
	}

	return <Modal open width={action === "saveRole" ? 680 : undefined} title={action === "resetPassword" ? `重置「${editor.user.username}」的密码` : titles[action]} onCancel={onClose} onOk={() => form.submit()}
		confirmLoading={busy} okText={clear ? "清空密码" : "确认"} okButtonProps={{danger: clear}} cancelText="取消">
		<Form form={form} layout="vertical" onFinish={submit} onFinishFailed={() => setTab("features")} initialValues={action === "grant" ? defaults : {name: role?.name, items: role?.items ?? []}}>
			{action === "create" && <Form.Item name="username" label="用户名"
				rules={[{required: true, pattern: /^\S{1,48}$/u, message: "请输入 1 至 48 个字符，不能包含空白"}]}>
				<Input autoComplete="off" />
			</Form.Item>}
			{action === "password" && <>
				<Form.Item label="当前密码" name="currentPassword" extra={root && "首次设置可留空。设置后，重新启动 App 需登录。"}
					rules={[{required: !root, message: "请输入当前密码"}]}>
					<Input.Password autoComplete="current-password" />
				</Form.Item>
				{root && <Form.Item><Checkbox checked={clear} onChange={e => setClear(e.target.checked)}>
					清空 root 密码，允许免密登录
				</Checkbox></Form.Item>}
			</>}
			{(action === "create" || action === "password" || action === "resetPassword") && !clear && <>
				<Form.Item name="password" label={action === "create" ? "初始密码" : "新密码"}
					rules={[newPasswordRule]}>
					<Input.Password autoComplete="new-password" />
				</Form.Item>
				<Form.Item name="confirm" label="确认密码" dependencies={["password"]}
					rules={[({getFieldValue}) => ({
						validator: (_, value) => value && value === getFieldValue("password")
							? Promise.resolve() : Promise.reject(new Error("请重复输入相同的密码"))
					})]}><Input.Password autoComplete="new-password" /></Form.Item>
			</>}
			{action === "move" && <Form.Item name="parentId" label={`为 ${editor.user.username} 选择新上级`}
				extra="调整后，用户及其下级的权限将根据新层级重新计算。"
				rules={[{required: true, message: "请选择上级"}]}>
				<Select showSearch={{optionFilterProp: "label"}} options={choices} placeholder="选择上级" />
			</Form.Item>}
			{action === "saveRole" && <Form.Item name="name" label="角色名称"
				extra="保存后，所有已绑定此角色的用户将同步更新权限。"
				rules={[{required: true, whitespace: true, message: "请输入角色名称"}]}>
				<Input />
			</Form.Item>}
			{action === "grant" && <>
				<Form.Item label="授权范围" name="scope">
					<Radio.Group options={[{value: "selected", label: "指定下级"}, {value: "all", label: "所有下级（含未来下级）"}]} />
				</Form.Item>
				{scope !== "all" && <Form.Item name="targets" rules={[{type: "array", min: 1, required: true, message: "请选择下级"}]}>
					<Select mode="multiple" showSearch={{optionFilterProp: "label"}} options={choices} placeholder="选择一个或多个下级" />
				</Form.Item>}
				<Form.Item name="kind" label="授权方式">
					<Radio.Group options={[{value: "direct", label: "直接授权"}, {value: "role", label: "绑定角色"}]} />
				</Form.Item>
				{kind === "role" && <Form.Item name="roleIds" label="角色" extra="可同时绑定多个角色，角色修改后自动同步。"
					rules={[{type: "array", min: 1, required: true, message: "请选择角色"}]}>
					<Select mode="multiple" showSearch={{optionFilterProp: "label"}} options={roles.map(r => ({value: r.id, label: r.name}))} placeholder="选择我的角色模板" />
				</Form.Item>}
			</>}
			{action === "grant" && kind !== "role" && picker}
			{action === "saveRole" && <>
				<Tabs activeKey={tab} onChange={setTab} items={[
					{key: "features", label: "功能权限", forceRender: true, children: picker},
					{key: "shares", label: "数据共享", children:
						<RoleTree me={me} roleId={role?.id} sent={sent} changes={changes} onChange={setChanges} />}
				]} />
				<Typography.Paragraph type="secondary">角色可只配置数据共享。调整功能权限不会撤销已共享的资源。</Typography.Paragraph>
				<ChangeSummary changes={changes} sent={sent} />
			</>}
			{action === "grant" && scope === "all" && <Alert type="warning" showIcon title="授权将覆盖所有层级的当前及未来下级。" />}
		</Form>
	</Modal>;
}
