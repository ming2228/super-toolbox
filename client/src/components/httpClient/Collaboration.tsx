import {useEffect, useMemo, useState} from "react";
import {Alert, Button, Checkbox, Empty, Flex, Input, Modal, Popconfirm, Select, Spin, Table, Tabs, Tree, Typography, message} from "antd";
import http, {type HttpChange, type HttpDiff, type HttpField, type HttpOverview} from "../../http/httpClient.ts";
import {HttpFields} from "./HttpFields.tsx";
import {buildChanges, fieldLabel} from "./httpChanges.ts";

type Operation = "restoreFields" | "publish" | "update" | "submit" | "reset" | "accept" | "reject";
const labels: Record<Operation, string> = {
	restoreFields: "恢复所选字段", publish: "发布所选变更", update: "接受所选更新", submit: "提交合并申请",
	reset: "恢复至个人基准", accept: "合入工作区", reject: "拒绝此申请"
};
const instructions: Record<Operation, string> = {
	restoreFields: "只恢复仍存在的资源字段到个人工作区，不变更公共版本。下架资源请在回收站恢复。",
	publish: "发布前请检查请求头、地址、脚本和示例中的敏感信息。认证凭据默认隐藏。Cookie 会话和登录历史不参与发布。",
	update: "仅更新所选内容。保留个人覆盖时，更新共享基准后仍使用个人值。",
	submit: "个人修改仅在你自己的工作区生效。提交前请检查敏感信息，持有人审核合入后仍需手动发版。",
	reset: "所选个人修改将丢失，此操作不可撤销。",
	accept: "请核对敏感信息与冲突。合入后申请将关闭，未选项不会合入。请核对工作区后手动发版。",
	reject: "拒绝会关闭整份申请。"
};

function Value({label, value}: {label: string; value: unknown}) {
	return <div style={{flex: 1, minWidth: 0}}>
		<Typography.Text type="secondary">{label}</Typography.Text>
		<pre style={{whiteSpace: "pre-wrap", overflowWrap: "anywhere", padding: 10, background: "rgba(127,127,127,.09)"}}>
			{value === undefined ? "（无）" : typeof value === "string" ? value || "（空字符串）" : JSON.stringify(value, null, 2)}
		</pre>
	</div>;
}

type Submit = (action: Operation, keys: string[], title: string, keepPersonal?: boolean) => void;

function Changes({changes, mode, submit, busy}: {
	changes: HttpChange[]; mode: "restoreFields" | "publish" | "submit" | "update" | "accept"; submit: Submit; busy: boolean;
}) {
	const {roots, leaves, selection} = useMemo(() => buildChanges(changes), [changes]);
	const [checked, setChecked] = useState<string[]>([]);
	const [focus, setFocus] = useState("");
	const [keepPersonal, setKeepPersonal] = useState(true);
	const [title, setTitle] = useState("");
	const current = leaves.get(focus) ?? changes[0];
	const keys = selection(checked);
	const explicit = selection(checked, false);
	const hasNew = checked.some(key => leaves.get(key)?.field === "create");
	const selected = new Set(explicit);
	const dependencies = keys.filter(key => !selected.has(key)).map(key => leaves.get("field:" + key)!);
	function action(op: Operation) {
		const disabled = busy || (op === "reset" && hasNew) || (!keys.length && op !== "reject");
		const danger = op === "reset" || op === "reject";
		return <Popconfirm title={labels[op] + "？"} description={<div style={{maxWidth: 320}}>
			{instructions[op]}
			{op === "update" && !keepPersonal && <Typography.Text type="danger">所选字段的个人覆盖将被清除。</Typography.Text>}
			{!danger && dependencies.length > 0 && <div style={{maxHeight: 140, overflow: "auto"}}>
				<strong>操作将包含以下新增上级项目的全部公开字段</strong>
				{dependencies.map(item => <div key={item.key}>{item.path.join(" / ")}</div>)}
			</div>}
		</div>}
			okButtonProps={{danger}} disabled={disabled} onConfirm={() => submit(op, op === "reset" ? explicit : keys, title, keepPersonal)}>
			<Button disabled={disabled} danger={danger} type={danger ? "default" : "primary"}>{labels[op]}</Button>
		</Popconfirm>;
	}
	if (!current && mode !== "accept") return <Empty description="暂无差异" />;
	const [from, to] = {
		restoreFields: ["当前工作区", "历史版本"], publish: ["已发布", "当前工作区"], submit: ["个人基准", "个人修改"],
		update: ["个人基准", "最新版本"], accept: ["持有人工作区", "申请内容"]
	}[mode];
	return <Flex vertical gap={12}>
		<Alert type={mode === "update" ? "info" : "warning"} showIcon title={instructions[mode]} />
		<div style={{display: "grid", gridTemplateColumns: "32% 1fr", gap: 14, height: "43vh"}}>
			<div style={{overflow: "auto"}}>
				<Tree checkable defaultExpandAll blockNode treeData={roots} checkedKeys={checked}
					selectedKeys={current ? ["field:" + current.key] : []}
					onCheck={(values, info) => {
						setChecked((Array.isArray(values) ? values : values.checked).map(String));
						if (info.node.isLeaf) setFocus(String(info.node.key));
					}}
					onSelect={(_, info) => {if (info.node.isLeaf) setFocus(String(info.node.key));}} />
			</div>
			<div style={{overflow: "auto"}}>
				{current ? <>
					<Typography.Paragraph strong>{current.path.join(" / ")} · {fieldLabel(current)}</Typography.Paragraph>
					{current.conflict && <Alert type="warning" title="当前值与基准有冲突" showIcon />}
					{current.conflict && <Value label={mode === "update" ? "个人工作区" : mode === "submit" ? "最新版本" : "基准"} value={current.base} />}
					<Flex gap={10}>
						<Value label={from} value={current.before} />
						<Value label={to} value={current.after} />
					</Flex>
				</> : <Empty description="没有可合入的差异" />}
			</div>
		</div>
		<Flex align="center" gap={10} wrap>
			<span>已选 {explicit.length} / {changes.length} 项{keys.length > explicit.length && "，" + labels[mode] + "时将同时新建 " + (keys.length - explicit.length) + " 个上级项目"}</span>
			{(mode === "submit" || mode === "publish") && <Input placeholder="变更说明" style={{flex: 1, minWidth: 128}}
				value={title} onChange={e => setTitle(e.target.value)} />}
			{mode === "update" && <Checkbox checked={keepPersonal} onChange={event => setKeepPersonal(event.target.checked)}>
				保留个人覆盖
			</Checkbox>}
			{mode === "submit" && hasNew && <Typography.Text type="secondary">个人新增项请在目录树中删除</Typography.Text>}
			{mode === "submit" && action("reset")}
			{mode === "accept" && action("reject")}
			{action(mode)}
		</Flex>
	</Flex>;
}

const when = (n: number) => new Date(n).toLocaleString();

export function Collaboration({initialId, initialResource, close, refresh}: {
	initialId: string | null; initialResource?: string; close: () => void; refresh: () => void;
}) {
	const [overview, setOverview] = useState<HttpOverview>();
	const [section, setSection] = useState("collections");
	const [id, setId] = useState(initialId);
	const [past, setPast] = useState<{target: number; changes: HttpChange[]}>();
	const [mergeId, setMergeId] = useState<string>();
	const [diff, setDiff] = useState<HttpDiff>();
	const [changed, setChanged] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [revision, setRevision] = useState(0);
	const collection = overview?.collections.find(c => c.id === id) ?? overview?.collections[0];
	const pending = overview?.merges.filter(m => m.status === "pending") ?? [];
	const review = pending.find(m => m.id === mergeId) ?? pending[0];
	useEffect(() => {
		let active = true;
		void http.collab<HttpOverview>({action: "overview"}).then(res => {
			if (!active) return;
			if (res.code === 200) setOverview(res.result);
			else setError(res.message);
		});
		return () => {active = false;};
	}, [revision]);

	useEffect(() => {
		const body = section === "collections" && collection
			? {action: "diff" as const, collectionId: collection.id, owner: collection.owner}
			: section === "review" && review ? {action: "review" as const, mergeId: review.id} : null;
		if (!body) return;
		let active = true;
		void http.collab<HttpDiff>(body).then(res => {
			if (!active) return;
			if (res.code === 200) setDiff(res.result);
			else setError(res.message);
		});
		return () => {active = false;};
	}, [section, collection, review]);

	function clear() {
		setError("");
		setPast(undefined);
		setDiff(undefined);
	}

	async function run(body: Parameters<typeof http.collab>[0]) {
		setBusy(true);
		const res = await http.collab(body);
		setBusy(false);
		if (res.code !== 200) {
			message.error(res.message || "操作失败，请刷新重试");
			return;
		}
		message.success(body.action === "accept" ? "已合入工作区，请核对后手动发版" : "操作成功");
		if (["restoreFields", "reset", "update", "accept", "restore", "purge"].includes(body.action)) refresh();
		else reload();
	}

	async function saveField(row: HttpField, value?: unknown) {
		if (!collection || !diff) return false;
		const {id: collectionId, owner} = collection;
		const common = {collectionId, version: diff.version, key: row.key};
		setBusy(true);
		const result = await http.collab(owner ?
			{...common, action: "override", owner, value, reset: value === undefined} :
			{...common, action: "visibility", hidden: !row.hidden});
		if (result.code !== 200) {
			setBusy(false);
			message.error(result.message || "保存失败，请刷新重试");
			return false;
		}
		if (owner) setChanged(true);
		const next = await http.collab<HttpDiff>({action: "diff", collectionId, owner});
		setBusy(false);
		if (next.code === 200) setDiff(next.result);
		else {
			setDiff(undefined);
			setError(next.message);
		}
		return true;
	}

	const submit: Submit = (action, keys, title, keepPersonal) => {
		if (action === "restoreFields") {
			if (collection && diff && past) void run({action, collectionId: collection.id, version: diff.version, target: past.target, keys});
		} else if (action === "accept" || action === "reject") {
			if (review) void run({action, mergeId: review.id, keys, title});
		} else if (collection && diff) {
			void run({action, collectionId: collection.id, owner: collection.owner, version: diff.version, keys, title, ...(action === "update" ? {keepPersonal} : {})});
		}
	};
	function reload() {
		clear();
		setOverview(undefined);
		setRevision(v => v + 1);
	}

	const loading = error ? <Alert type="error" title={error} action={<Button size="small" onClick={reload}>重试</Button>} /> : <Spin />;
	return <Modal open title="HTTP 集合协作" width={1080} footer={null} onCancel={changed ? refresh : close} closable={!busy} keyboard={!busy} mask={{closable: false}}>
		{!overview ? loading : <Spin spinning={busy}>
			<Tabs tabBarExtraContent={<Button size="small" onClick={reload}>刷新</Button>} activeKey={section} onChange={key => {clear(); setSection(key);}} items={[
				{key: "collections", label: "集合版本"},
				{key: "review", label: "合并审核 (" + pending.length + ")"},
				{key: "events", label: "上下架记录"},
				{key: "trash", label: "回收站 (" + overview.trash.length + ")"}
			]} />
			{section === "events" && <Table size="small" dataSource={overview.events} rowKey={r => JSON.stringify(r)} columns={[
				{title: "共享人", dataIndex: "by"}, {title: "版本", dataIndex: "version"},
				{title: "变更", dataIndex: "title"}, {title: "时间", dataIndex: "at", render: when}
			]} />}
			{past && <Modal open width={990} title={"对比历史版本 v" + past.target} footer={null} onCancel={() => setPast(undefined)}>
				<Changes changes={past.changes} mode="restoreFields" submit={submit} busy={busy} />
			</Modal>}
			{section === "collections" && (collection ? <>
				<Select style={{width: "100%"}} value={collection.id} onChange={v => {clear(); setId(v);}}
					options={overview.collections.map(c => ({value: c.id, label: c.name + " · " +
						(c.owner ? "来自 " + (c.ownerName || c.owner) + " · " + (c.mixed ? "混合版本" : "个人 v" + (c.base ?? 0)) + " · " : "我持有 · ") +
						(c.version ? "最新 v" + c.version : "未发布")}))} />
				{!diff ? loading : <Tabs key={collection.id} defaultActiveKey={initialResource && collection.id === initialId ? "fields" : undefined} destroyOnHidden items={[
					...(collection.owner ? [{key: "updates", label: "可用更新 (" + diff.updates.length + ")",
						children: <Changes changes={diff.updates} mode="update" submit={submit} busy={busy} />}] : []),
					{key: "changes", label: (collection.owner ? "个人修改" : "待发布") + " (" + diff.changes.length + ")",
						children: <Changes changes={diff.changes} mode={collection.owner ? "submit" : "publish"} submit={submit} busy={busy} />},
					{key: "fields", label: collection.owner ? "共享值与个人覆盖" : "字段可见性",
						children: <HttpFields rows={diff.fields ?? []} initialResource={collection.id === initialId ? initialResource : undefined}
							shared={!!collection.owner} busy={busy} save={saveField} />},
					{key: "history", label: "版本记录", children: <Table rowKey="version" size="small" dataSource={diff.history} columns={[
						{title: "版本", dataIndex: "version"}, {title: "说明", dataIndex: "title"}, {title: "发布时间", dataIndex: "at", render: when},
						{title: "操作", hidden: !!collection.owner, render: (_, record) => <Button size="small" disabled={busy}
							onClick={async () => {
								setBusy(true);
								const res = await http.collab<{changes: HttpChange[]}>({action: "history", collectionId: collection.id, version: diff.version, target: record.version});
								setBusy(false);
								if (res.code === 200 && res.result) setPast({target: record.version, changes: res.result.changes});
								else message.error(res.message);
							}}>对比工作区</Button>}
					]} />}
				]} />}
			</> : <Empty description="暂无集合" />)}
			{section === "review" && (review ? <Flex vertical gap={12}>
				<Select value={review.id} onChange={v => {clear(); setMergeId(v);}}
					options={pending.map(m => ({value: m.id, label: m.by + " · " + (m.title || "未填写说明")}))} />
				{diff ? <Changes mode="accept" changes={diff.changes} submit={submit} busy={busy} /> : loading}
				{error && <Popconfirm title="拒绝并关闭这份申请？" onConfirm={() => submit("reject", [], "")}>
					<Button danger>拒绝此申请</Button>
				</Popconfirm>}
			</Flex> : <Empty description="暂无待审核申请" />)}
			{section === "trash" && <Table size="small" rowKey="id" dataSource={overview.trash} columns={[
				{title: "名称", dataIndex: "name"},
				{title: "原路径", render: (_, item) => Array.isArray(item.path) ? item.path.join(" / ") : item.path},
				{title: "移入时间", dataIndex: "deletedAt", render: when},
				{title: "操作", render: (_, item) => <Flex gap={8}>
					<Button size="small" onClick={() => void run({action: "restore", id: item.id})}>恢复</Button>
					<Popconfirm title={"永久删除「" + item.name + "」及下级内容？此操作无法撤销。"} okButtonProps={{danger: true}}
						onConfirm={() => run({action: "purge", id: item.id})}>
						<Button size="small" danger>永久删除</Button>
					</Popconfirm>
				</Flex>}
			]} />}
		</Spin>}
	</Modal>;
}
