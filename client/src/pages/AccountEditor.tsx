import {ChangeSummary, ShareResourceTree, useConnections} from "./ShareResourceTree";
import {roleChanges, type Change} from "./shareChanges";
import {newPasswordRule} from "../utils/accountPassword.ts";
import {usesLocalService} from "../http/serviceContext.ts";
import {useState} from "react";
import {Alert, Checkbox, Flex, Form, Input, Modal, Radio, Select, Tabs, Typography} from "antd";
import type {Account, Role, RoleItem, Snapshot, ResourceShare} from "../http/accounts";
import {grantOptions, grantRequest, initialGrant, type GrantFields, userOptions} from "./accountOptions";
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

function FeaturePicker({available, value = [], onChange}: {
	available: string[];
	value?: RoleItem[];
	onChange?: (items: RoleItem[]) => void;
}) {
	const features = [...new Set([...available, ...value.map(item => item.feature)])];
	if (!features.length) return <Typography.Text type="secondary">你还没有可转授的功能。</Typography.Text>;
	return <div style={{maxHeight: "38vh", overflowY: "auto", paddingRight: 8}}>
		{features.map(feature => {
			const selected = value.find(item => item.feature === feature);
			const allowed = available.includes(feature);
			const update = (checked: boolean, delegate: boolean) => {
				const next = value.filter(item => item.feature !== feature);
				if (checked) next.push({feature, delegate});
				onChange?.(next);
			};
			return <Flex key={feature} justify="space-between" align="center" style={{minHeight: 34}}>
				<Checkbox checked={!!selected} disabled={!allowed && !selected}
					onChange={e => update(e.target.checked, false)}>
					{featureTitle(feature)}{!allowed && "（已失效）"}
				</Checkbox>
				<Checkbox checked={!!selected?.delegate} disabled={!selected || !allowed}
					onChange={e => update(true, e.target.checked)}>可转授权</Checkbox>
			</Flex>;
		})}
	</div>;
}

type Fields = GrantFields & {
	username: string;
	password: string;
	currentPassword?: string;
	parentId: string;
	name: string;
};

function RoleTree({me, roleId, sent, features, changes, onChange}: {
	me: Account; roleId?: string; sent: ResourceShare[]; features: string[]; changes: Change[]; onChange: (next: Change[]) => void;
}) {
	const lists = useConnections(me.features);
	return <ShareResourceTree {...lists} sent={sent} recipients={[{roleId, features}]}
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
	const items = Form.useWatch("items", form) ?? role?.items ?? [];
	const features = items.map(i => i.feature);
	const sent = (snapshot.shares ?? []).filter(s => role && s.by === me.id && s.roleId === role.id);
	const delta = roleChanges(sent, features, changes);
	const picker = <Form.Item name="items" label="选择功能" rules={[{required: true, type: "array", min: 1, message: "至少选择一项功能"}]}>
		<FeaturePicker available={grantOptions(me.delegable)} />
	</Form.Item>;
	const choices = userOptions(accounts, me.id, action === "move" ? editor.user : undefined);

	function submit(values: Fields) {
		const {username, password, currentPassword, parentId, name, items} = values;
		switch (editor.action) {
			case "password": return onSave({action, currentPassword: currentPassword ?? "", password: clear ? "" : password});
			case "resetPassword": return onSave({action, id: editor.user.id, password});
			case "create": return onSave({action, username, password});
			case "move": return onSave({action, id: editor.user.id, parentId});
			case "saveRole": return onSave({action, id: role?.id, name, items, changes: delta});
			case "grant": return onSave(grantRequest(values));
		}
	}

	return <Modal open width={action === "saveRole" ? 680 : undefined} title={action === "resetPassword" ? `重置「${editor.user.username}」的密码` : titles[action]} onCancel={onClose} onOk={() => form.submit()}
		confirmLoading={busy} okText={clear ? "清空密码" : "确认"} okButtonProps={{danger: clear}} cancelText="取消">
		<Form form={form} layout="vertical" onFinish={submit} onFinishFailed={() => setTab("features")} initialValues={action === "grant" ? defaults : {name: role?.name, items: role?.items}}>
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
						<RoleTree me={me} roleId={role?.id} sent={sent} features={features} changes={changes} onChange={setChanges} />}
				]} />
				<Typography.Paragraph type="secondary">取消功能权限会同时撤销该类连接共享。</Typography.Paragraph>
				<ChangeSummary changes={delta.map(c => ({...c, roleId: role?.id}))} sent={sent} />
			</>}
			{action === "grant" && scope === "all" && <Alert type="warning" showIcon title="授权将覆盖所有层级的当前及未来下级。" />}
		</Form>
	</Modal>;
}
