import {Button, Modal, Table} from "antd";

interface Props {
	open: boolean;
	connections: RedisTool.Connection[];
	mismatches: RedisTool.RedisBatchMismatch[];
	confirmLoading?: boolean;
	onCancel: () => void;
	onConfirm: () => void;
}

function connectionName(connections: RedisTool.Connection[], id: string): string {
	return connections.find((c) => c.id === id)?.name ?? id;
}

export default function RedisTypeMismatchModal({
	open,
	connections,
	mismatches,
	confirmLoading,
	onCancel,
	onConfirm
}: Props) {
	return (
		<Modal
			title="类型冲突"
			open={open}
			onCancel={onCancel}
			maskClosable={!confirmLoading}
			closable={!confirmLoading}
			footer={[
				<Button key="cancel" onClick={onCancel} disabled={confirmLoading}>
					取消
				</Button>,
				<Button key="ok" danger type="primary" loading={confirmLoading} onClick={onConfirm}>
					确认覆盖
				</Button>
			]}
		>
			<Table
				size="small"
				pagination={false}
				rowKey={(row) => `${row.connectionId}:${row.db}:${row.key}`}
				dataSource={mismatches}
				columns={[
					{
						title: "连接名",
						dataIndex: "connectionId",
						render: (id: string) => connectionName(connections, id)
					},
					{title: "DB", dataIndex: "db"},
					{title: "key", dataIndex: "key"},
					{title: "清单类型", dataIndex: "expectedType"},
					{title: "现有类型", dataIndex: "actualType"}
				]}
			/>
		</Modal>
	);
}
