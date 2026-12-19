import {useEffect, useState} from "react";
import {Alert, Button, Checkbox, Empty, Flex, Input, Spin, Tag, Tree, Typography} from "antd";
import type {ResourceKind, ResourceShare} from "../http/accounts";
import manager from "../http/databaseManager";
import redis from "../http/redis";
import cos from "../http/tencentCos";
import {canShare, sharedName, type Connection} from "./connectionSharing";
import {featureByKind, key, revoke, selection, shareMatrix, update, type Change, type Recipient, type Resource} from "./shareChanges";

export const tools = {
	mysql: {name: "MySQL", list: manager.list},
	redis: {name: "Redis", list: redis.listConnections},
	cos: {name: "腾讯 COS", list: cos.listConnections}
};
const kinds = Object.keys(tools) as ResourceKind[];
type Lists = Partial<Record<ResourceKind, Connection[]>>;

export function useConnections(features: string[]) {
	const [connections, setConnections] = useState<Lists>({});
	const [errors, setErrors] = useState<string[]>([]);
	const [loading, setLoading] = useState(true);
	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		const lists: Lists = {};
		const failures: string[] = [];
		void Promise.all(kinds.filter(k => features.includes(featureByKind[k])).map(async k => {
			try {
				const res = await tools[k].list();
				if (!res.success) throw new Error(res.message);
				lists[k] = res.result;
			} catch {
				failures.push(tools[k].name);
			}
		})).then(() => {
			if (cancelled) return;
			setConnections(lists);
			setErrors(failures);
			setLoading(false);
		});
		return () => { cancelled = true; };
	}, [features]);
	return {connections, errors, loading};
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

export function ShareResourceTree({sent, recipients, changes, onChange, connections, loading, errors, initial}: Props) {
	const [search, setSearch] = useState("");
	const [focus, setFocus] = useState(initial);
	const [expanded, setExpanded] = useState<React.Key[]>(kinds);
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
	const treeData = kinds.flatMap(kind => {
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
	return <Flex vertical gap={8}>
		<Flex wrap align="center" gap={8}>
			<Input allowClear style={{flex: 1, minWidth: 130}} placeholder="搜索连接或类型" value={search}
				onChange={e => { setSearch(e.target.value); setExpanded(kinds); }} />
			<Button size="small" onClick={() => setExpanded(kinds)}>全部展开</Button>
			<Button size="small" onClick={() => setExpanded([])}>全部收起</Button>
		</Flex>
		{focus && <Tag closable onClose={() => setFocus(undefined)}>仅显示指定连接 · 关闭查看全部</Tag>}
		{errors.length > 0 && <Alert type="warning" title={errors.join("、") + " 连接加载失败，请刷新重试"} />}
		<Typography.Text type="secondary">分类勾选仅影响当前显示的连接。半选表示部分已授权，仅对已开通功能的对象生效。</Typography.Text>
		{loading ? <Spin /> : treeData.length ?
			<div style={{maxHeight: "38vh", overflow: "auto"}}>
				<Tree selectable={false} blockNode expandedKeys={expanded} onExpand={setExpanded} treeData={treeData} />
			</div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无匹配的可共享连接" />}
		{treeData.some(t => t.key === "cos") &&
			<Alert type="warning" showIcon title="COS 签名链接会包含 SecretId，不包含 SecretKey。撤销共享后，已签发的链接仍可使用至到期。" />}
	</Flex>;
}
