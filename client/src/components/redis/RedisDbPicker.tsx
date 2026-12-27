import {Button, Checkbox, Flex, Popover} from "antd";
import {DownOutlined} from "@ant-design/icons";

type Props = {
	options: {value: number; label: string}[];
	value: number[];
	onChange: (value: number[]) => void;
	disabled?: boolean;
};

export function RedisDbPicker({options, value, onChange, disabled}: Props) {
	const selected = new Set(value);
	const ids = options.map(option => option.value);
	const count = ids.filter(id => selected.has(id)).length;
	const all = count > 0 && count === ids.length;
	const title = all ? "全部" : "已选" + count + "项";
	return <Popover trigger="click" placement="bottomLeft" arrow={false}
		open={disabled ? false : undefined}
		content={<Flex vertical gap={6} style={{minWidth:128}}>
			<Checkbox checked={all} indeterminate={count > 0 && !all} disabled={!ids.length}
				onChange={() => onChange(all ? [] : ids)}>全部</Checkbox>
			<Flex vertical gap={6} style={{maxHeight:"min(320px, 45vh)", overflowY:"auto", paddingRight:8}}>
				{options.map(({value:id, label}) => <Checkbox key={id} checked={selected.has(id)}
					onChange={e => onChange(ids.filter(db => db === id ? e.target.checked : selected.has(db)))}>
					{label}
				</Checkbox>)}
			</Flex>
		</Flex>}>
		<Button disabled={disabled || !ids.length} aria-label={"DB " + title}
			style={{minWidth:128, justifyContent:"space-between"}}>{title}<DownOutlined style={{fontSize:11}}/></Button>
	</Popover>;
}
