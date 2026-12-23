import {useMemo, useState} from "react";
import {Button, Flex, Input, Typography} from "antd";
import {CloseOutlined, DownOutlined, UpOutlined} from "@ant-design/icons";
import type {Source} from "./debugApi";

export type OpenSource = Omit<Source, "text"> & {line: number};

export function sourceKey(file: Omit<Source, "text">) {
	return JSON.stringify([file.origin, file.module, file.label, file.path]);
}

export function FileFind({source, close, jump}: {source: Source; close: () => void; jump: (line: number) => void}) {
	const [query, setQuery] = useState("");
	const [index, setIndex] = useState(-1);
	const lines = useMemo(() => source.text.toLowerCase().split("\n"), [source.text]);
	const needle = query.toLowerCase();
	const hits = useMemo(() => needle ? lines.flatMap((line, i) => line.includes(needle) ? [i + 1] : []) : [], [lines, needle]);
	function move(delta: number) {
		if (!hits.length) return;
		const next = ((index < 0 && delta < 0 ? 0 : index) + delta + hits.length) % hits.length;
		setIndex(next);
		jump(hits[next]);
	}
	return <Flex className="java-find" align="center" gap={4}>
		<Input autoFocus allowClear size="small" placeholder="查找当前文件 · Enter 下一处" value={query}
			onChange={e => {setQuery(e.target.value); setIndex(-1);}}
			onPressEnter={e => move(e.shiftKey ? -1 : 1)} />
		<Typography.Text style={{whiteSpace: "nowrap"}} type="secondary">{index + 1} / {hits.length}</Typography.Text>
		<Button size="small" type="text" aria-label="上一处" disabled={!hits.length} icon={<UpOutlined />} onClick={() => move(-1)} />
		<Button size="small" type="text" aria-label="下一处" disabled={!hits.length} icon={<DownOutlined />} onClick={() => move(1)} />
		<Button size="small" type="text" aria-label="关闭查找" icon={<CloseOutlined />} onClick={close} />
	</Flex>;
}
