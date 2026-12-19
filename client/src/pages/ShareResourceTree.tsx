import {useEffect, useState} from "react";
import {Alert, Button, Checkbox, Empty, Flex, Input, Spin, Tag, Tree, Typography} from "antd";
import {getHttpResources, type HttpResource, type ResourceShare} from "../http/accounts";
import manager from "../http/databaseManager";
import redis from "../http/redis";
import cos from "../http/tencentCos";
import {canShare, sharedName, type Connection} from "./connectionSharing";
import {canShareHttp, httpGrants, featureByKind, key, revoke, selection, shareMatrix, update, type Change, type Recipient, type Resource} from "./shareChanges";

export const tools = {
	mysql: {name: "MySQL", list: manager.list},
	redis: {name: "Redis", list: redis.listConnections},
	cos: {name: "腾讯 COS", list: cos.listConnections}
};
const kinds = Object.keys(tools) as (keyof typeof tools)[];
type Lists = Partial<Record<keyof typeof tools, Connection[]>>;

export function useConnections(features: string[]) {
	const [resources, setResources] = useState<HttpResource[]>([]);
	const [connections, setConnections] = useState<Lists>({});
	const [errors, setErrors] = useState<string[]>([]);
	const [loading, setLoading] = useState(true);
	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		const lists: Lists = {};
		const failures: string[] = [];
		const requests = kinds.filter(k => features.includes(featureByKind[k])).map(async k => {
			try {
				const res = await tools[k].list();
				if (!res.success) throw new Error(res.message);
				lists[k] = res.result;
			} catch {
				failures.push(tools[k].name);
			}
		});
		let http: HttpResource[] = [];
		if (features.includes(featureByKind.http)) {
			requests.push(getHttpResources().then(items => {
				http = items.filter(canShareHttp);
			}).catch(() => { failures.push("HTTP"); }));
		}
		void Promise.all(requests).then(() => {
			if (cancelled) return;
			setResources(http);
			setConnections(lists);
			setErrors(failures);
			setLoading(false);
		});
		return () => { cancelled = true; };
	}, [features]);
	return {connections, resources, errors, loading, hasHttp: features.includes(featureByKind.http)};
}

export function ChangeSummary({changes, sent}: {changes: Change[]; sent: ResourceShare[]}) {
	const revoked = changes.filter(c => c.delegate === null).length;
	const existing = new Set(sent.map(s => key(revoke(s))));
	const added = changes.filter(c => c.delegate !== null && !existing.has(key(c))).length;
	return <Typography.Text>新增 {added} · 修改 {changes.length - revoked - added} · 撤销 {revoked}</Typography.Text>;
}

type Props = ReturnType<typeof useConnections> & {
	sent: ResourceShare[];
	recipients: Recipient[];
	changes: Change[];
	onChange: (changes: Change[]) => void;
	initial?: Resource;
};

export function ShareResourceTree({sent, recipients, changes, onChange, connections, resources, hasHttp, loading, errors, initial}: Props) {
	const [search, setSearch] = useState("");
	const [focus, setFocus] = useState(initial);
	const [expanded, setExpanded] = useState<React.Key[]>();
	const allKeys = [...kinds, "http", ...resources.map(r => r.id)];
	const query = search.trim().toLowerCase();
	const cellsFor = shareMatrix(sent, recipients, changes);
	function row(name: string, cells: ReturnType<typeof cellsFor>, group = false) {
		return <Flex align="center" justify="space-between" gap={8} wrap>
			<Checkbox aria-label={group ? "全选 " + name : "共享 " + name} {...selection(cells)}
				onChange={e => onChange(update(changes, cells, e.target.checked))}>
				{group ? <strong>{name}</strong> : name}
			</Checkbox>
			{!group && recipients.length > cells.length &&
				<Tag>{cells.length ? cells.length + "/" + recipients.length + " 可共享" : "未开通此功能"}</Tag>}
			<Checkbox aria-label={"允许转共享 " + name} {...selection(cells, true)}
				onChange={e => onChange(update(changes, cells, e.target.checked, true))}>允许转共享</Checkbox>
		</Flex>;
	}
	const treeData: import("antd").TreeDataNode[] = kinds.flatMap(kind => {
		const items = connections[kind]?.filter(canShare)
			.filter(c => !focus || (focus.kind === kind && focus.resourceId === c.id))
			.filter(c => (tools[kind].name + " " + sharedName(c)).toLowerCase().includes(query))
			.map(c => ({c, cells: cellsFor({kind, resourceId: c.id})}));
		if (!items?.length) return [];
		return [{
			key: kind, title: row(tools[kind].name + " (" + items.length + ")", items.flatMap(i => i.cells), true),
			children: items.map(({c, cells}) => ({key: kind + ":" + c.id, title: row(sharedName(c), cells)}))
		}];
	});
	const children = new Map<string | null, HttpResource[]>();
	for (const item of resources) {
		const siblings = children.get(item.parentId) ?? [];
		siblings.push(item);
		children.set(item.parentId, siblings);
	}
	function httpNodes(parent: string | null, covered: Set<number>, showAll = false): import("antd").TreeDataNode[] {
		return (children.get(parent) ?? []).flatMap(item => {
			const type = item.id.startsWith("c:") ? "合集" : item.id.startsWith("f:") ? "文件夹" :
				item.id.startsWith("r:") ? "请求" : "转共享";
			const name = item.name + (item.by ? " · 来自 " + item.by : "");
			const match = showAll || (focus ? focus.resourceId === item.id : ("HTTP " + type + name).toLowerCase().includes(query));
			const grants = httpGrants(item, cellsFor, covered);
			const nested = httpNodes(item.id, grants.inherited, match);
			if (!nested.length && !match) return [];
			const title = <Flex align="center" gap={8} wrap>
				<Checkbox aria-label={"共享 " + name} {...selection(grants.eligible)}
					onChange={e => onChange(update(changes, grants.eligible, e.target.checked))}>
					<Tag>{type}</Tag>{name}
				</Checkbox>
				{covered.size > 0 && <Tag color="blue">{covered.size} 个对象由上级资源覆盖</Tag>}
				{recipients.length > 0 && !grants.eligible.length && !covered.size && <Tag>未开通此功能</Tag>}
				{item.editor ? <Checkbox aria-label={"编辑者 " + name} {...selection(grants.editable)}
					onChange={e => onChange(grants.switchEditor(changes, e.target.checked))}>编辑者</Checkbox> : <Tag>仅使用者</Tag>}
				<Checkbox aria-label={"允许转共享 " + name} {...selection(grants.active, true)}
					onChange={e => onChange(update(changes, grants.active, e.target.checked, true))}>允许转共享</Checkbox>
			</Flex>;
			return [{key: item.id, title, children: nested}];
		});
	}
	const showHttp = hasHttp && (!focus || focus.kind === "http" || focus.kind === "httpEditor");
	if (showHttp) {
		const roots = httpNodes(null, new Set());
		if (roots.length) treeData.push({key: "http", title: <strong>HTTP 客户端</strong>, children: roots});
	}
	return <Flex vertical gap={8}>
		<Flex wrap align="center" gap={8}>
			<Input allowClear style={{flex: 1, minWidth: 130}} placeholder="搜索资源或类型" value={search}
				onChange={e => { setSearch(e.target.value); setExpanded(undefined); }} />
			<Button size="small" onClick={() => setExpanded(undefined)}>全部展开</Button>
			<Button size="small" onClick={() => setExpanded([])}>全部收起</Button>
		</Flex>
		{focus && <Tag closable onClose={() => setFocus(undefined)}>仅显示指定资源 · 关闭查看全部</Tag>}
		{errors.length > 0 && <Alert type="warning" title={errors.join("、") + " 资源加载失败，请刷新重试"} />}
		<Typography.Text type="secondary">分类勾选仅影响当前显示的连接。半选表示部分已授权，仅对已开通功能的对象生效。</Typography.Text>
		{showHttp && <Typography.Text type="secondary">
			首次共享前，请持有人在 HTTP 客户端发版。勾选合集或文件夹会覆盖现有和未来新增的子资源。
			默认授予使用者，可新增示例。编辑者还可新增请求和文件夹。两者都可保存个人修改。
			切换身份可能撤销依赖原授权的转共享。
		</Typography.Text>}
		{loading ? <Spin /> : treeData.length ?
			<div style={{maxHeight: "38vh", overflow: "auto"}}>
				<Tree selectable={false} blockNode expandedKeys={expanded ?? allKeys} onExpand={setExpanded} treeData={treeData} />
			</div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无匹配的可共享资源" />}
		{treeData.some(t => t.key === "cos") &&
			<Alert type="warning" showIcon title="COS 签名链接会包含 SecretId，不包含 SecretKey。撤销共享后，已签发的链接仍可使用至到期。" />}
	</Flex>;
}
