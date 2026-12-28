import {useState} from "react";
import {LoadingOutlined} from "@ant-design/icons";
import {Button, Flex, Input, Pagination, Popconfirm} from "antd";

// The default numbered control shows the first, last, current and up to four neighboring pages.
const unfoldedPageCount = 7;

export type RowCountControl = {
	total?: number;
	start: () => void;
	task?: {index:number; id:string; stopping:boolean; stop:()=>void};
};

export default function DatabasePagination({count, page, confirmedPages, canFetchNext, busy, onPage}: {
	count?: RowCountControl;
	page: number; confirmedPages: number; canFetchNext?: boolean; busy: boolean;
	onPage: (page: number, fetchNext?: boolean) => void;
}) {
	const [jump, setJump] = useState("");
	const incremental = canFetchNext !== undefined;
	const target = /^\d+$/.test(jump.trim()) ? Number(jump) : 0;
	const valid = target >= 1 && target <= confirmedPages;
	const submit = () => {
		if (!valid || busy) return;
		onPage(target);
		setJump("");
	};

	return <Flex gap={6} align="center" wrap>
		{incremental && <Button size="small" disabled={busy || page === 1} onClick={() => onPage(page - 1)}>上一页</Button>}
		<Pagination size="small" className={incremental ? "database-page-numbers" : undefined}
			current={page} pageSize={1} total={confirmedPages} disabled={busy} showSizeChanger={false}
			onChange={(next) => onPage(next)} />
		{incremental && <Button size="small" disabled={busy || (page >= confirmedPages && !canFetchNext)}
			onClick={() => onPage(page + 1, true)}>下一页</Button>}
		{confirmedPages > unfoldedPageCount && <Flex gap={4} align="center">
			<Input className="database-page-jump" size="small" aria-label="跳转页码" inputMode="numeric"
				placeholder={`1–${confirmedPages}`} value={jump} disabled={busy} aria-invalid={Boolean(jump) && !valid}
				onChange={(event) => setJump(event.target.value)} onPressEnter={submit} />
			<Button size="small" disabled={busy || !valid} onClick={submit}>跳转</Button>
		</Flex>}
		{count?.task ? <Popconfirm key={count.task.id} title="确定停止统计行数吗？" description="保留当前页和上次统计结果。"
			okText="确定" cancelText="取消" okButtonProps={{danger:true}} onConfirm={count.task.stop} disabled={count.task.stopping}>
			<Button size="small" danger icon={<LoadingOutlined spin />} disabled={count.task.stopping}>
				{count.task.stopping ? "正在停止" : "停止统计"}
			</Button>
		</Popconfirm> : count && <Button size="small" disabled={busy} onClick={count.start}>统计行数</Button>}
	</Flex>;
}
