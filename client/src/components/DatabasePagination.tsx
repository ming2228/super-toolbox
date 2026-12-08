import {useState} from "react";
import {Button, Flex, Input, Pagination} from "antd";

// The default numbered control shows the first, last, current and up to four neighboring pages.
const unfoldedPageCount = 7;

export default function DatabasePagination({page, confirmedPages, canFetchNext, busy, onPage}: {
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
	</Flex>;
}
