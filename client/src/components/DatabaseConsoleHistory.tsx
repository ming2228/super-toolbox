import {useEffect, useState} from "react";
import {Alert, App, Button, Empty, Flex, Modal, Popconfirm, Spin, Table, Tooltip, Typography} from "antd";
import type {TableColumnsType} from "antd";
import type {DatabaseConsoleHistoryItem} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";

export default function DatabaseConsoleHistory({onClose, onRestore}: {
	onClose: () => void; onRestore: (id: number) => Promise<boolean>;
}) {
	const {message} = App.useApp();
	const [items, setItems] = useState<DatabaseConsoleHistoryItem[]>();
	const [error, setError] = useState("");
	const [reload, setReload] = useState(0);
	const [busyId, setBusyId] = useState<number>();
	useEffect(() => {
		let active = true;
		void manager.consoleHistory().then((response) => {
			if (!active) return;
			if (response.success) setItems(response.result);
			else setError(response.message);
		});
		return () => {active = false;};
	}, [reload]);

	const restore = async (id: number) => {
		setBusyId(id);
		if (await onRestore(id)) onClose();
		else setBusyId(undefined);
	};
	const remove = async (id: number) => {
		setBusyId(id);
		try {
			const response = await manager.deleteConsole(id);
			if (!response.success) {
				void message.error(response.message);
				return;
			}
			setItems((current) => current?.filter((item) => item.id !== id));
		} finally {
			setBusyId(undefined);
		}
	};

	const columns: TableColumnsType<DatabaseConsoleHistoryItem> = [
		{title: "名称", dataIndex: "name", width: 130, ellipsis: true},
		{
			title: "连接 / 架构", key: "connection", width: 180, ellipsis: true,
			render: (_, item) => [item.connectionName, item.database,
				!item.connectionAvailable && "连接已移除"].filter(Boolean).join(" / "),
		},
		{
			title: "SQL 摘要", dataIndex: "preview", ellipsis: {showTitle: false},
			render: (preview: string) => preview.trim() ? <Tooltip title={<span className="database-console-history-sql-tooltip">{preview}</span>}>
				<Typography.Text code>{preview.replace(/\s+/g, " ").trim()}</Typography.Text>
			</Tooltip> : "—",
		},
		{
			title: "关闭时间", dataIndex: "closedAt", width: 155,
			render: (closedAt: number) => new Date(closedAt).toLocaleString("zh-CN"),
		},
		{
			title: "操作", key: "actions", width: 150,
			render: (_, item) => <Flex gap={4} wrap={false}>
				<Button type="link" size="small" aria-label={`恢复${item.name}`}
					disabled={!item.connectionAvailable || Boolean(busyId)} onClick={() => void restore(item.id)}>恢复</Button>
				<Popconfirm title={`彻底删除「${item.name}」？`} description="保存的 SQL 草稿也会删除。"
					okText="彻底删除" cancelText="取消" okButtonProps={{danger: true}} onConfirm={() => remove(item.id)}>
					<Button type="link" danger size="small" disabled={Boolean(busyId)}
						aria-label={`彻底删除${item.name}`}>彻底删除</Button>
				</Popconfirm>
			</Flex>,
		},
	];

	return <Modal open title="已关闭的查询控制台" footer={null} width={960} onCancel={() => {if (!busyId) onClose();}}>
		{error ? <Alert type="error" title={error} action={<Button size="small"
			onClick={() => {setError(""); setReload((value) => value + 1);}}>重试</Button>} /> : !items ? <Spin />
			: !items.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无已关闭的查询控制台" />
				: <Table<DatabaseConsoleHistoryItem> size="small" rowKey="id" columns={columns} dataSource={items}
					pagination={false} scroll={{x: 800, y: "min(440px, 55vh)"}} />}
	</Modal>;
}
