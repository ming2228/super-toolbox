import {useState, type ReactNode} from "react";
import {Button, Divider, Dropdown, Input, Popover, theme, Typography, type MenuProps} from "antd";
import {CaretDownOutlined, CheckOutlined, SearchOutlined} from "@ant-design/icons";

type Choice = {key: string; name: string; detail?: string};
type Action = {label: string; icon: ReactNode; run: () => void; disabled?: boolean; danger?: boolean};

type Props = {
	label: string;
	value: string;
	icon: ReactNode;
	selected?: string | null;
	options: Choice[];
	disabled?: boolean;
	selectionDisabled?: boolean;
	footer?: ReactNode;
	actions: Action[];
	onSelect: (key: string) => void;
	contextItems: (item: Choice, closePicker: () => void) => NonNullable<MenuProps["items"]>;
};

export default function GitScopePicker({label, value, icon, selected, options, disabled, selectionDisabled, footer, actions, onSelect, contextItems}: Props) {
	const {token} = theme.useToken();
	const [open, setOpen] = useState(false);
	const [filter, setFilter] = useState("");
	const matches = options.filter(item =>
		[item.name, item.detail].some(text => text?.toLowerCase().includes(filter.trim().toLowerCase()))
	);
	const choose = (key: string) => {
		if (selectionDisabled) return;
		setOpen(false);
		onSelect(key);
	};
	const current = options.find(item => item.key === selected);
	const menu = (item: Choice) => ({items: [
		{key: "title", label: item.name, disabled: true},
		...contextItems(item, () => setOpen(false))
	]});
	// Let the nested Dropdown register with Popover so a menu click stays inside
	// the picker and Escape dismisses just the topmost popup.
	const content = <div className="git-picker-menu">
		{options.length > 0 && <>
			<Input autoFocus allowClear prefix={<SearchOutlined/>} placeholder={label === "当前仓库" ? "搜索仓库或路径" : "搜索本地分支"}
				value={filter} onChange={e => setFilter(e.target.value)}
				onPressEnter={e => {if (!e.nativeEvent.isComposing && matches.length === 1) choose(matches[0].key);}}/>
			<div className="git-picker-options">
				{matches.map(item => <Dropdown key={item.key} trigger={["contextMenu"]} menu={menu(item)}>
					<Button type="text" block aria-disabled={selectionDisabled} aria-pressed={selected === item.key} onClick={() => choose(item.key)}>
						<span className="git-picker-text" title={item.detail || item.name}>
							<span>{item.name}</span>
							{item.detail && <Typography.Text type="secondary">{item.detail}</Typography.Text>}
						</span>
						{selected === item.key && <CheckOutlined/>}
					</Button>
				</Dropdown>)}
				{!matches.length && <Typography.Text type="secondary">无匹配结果</Typography.Text>}
			</div>
		</>}
		{footer}
		{options.length > 0 && <Divider style={{margin:"8px 0"}}/>}
		{actions.map(item => <Button key={item.label} type="text" block icon={item.icon} disabled={item.disabled}
			danger={item.danger} onClick={() => {setOpen(false);item.run();}}>{item.label}</Button>)}
	</div>;
	return <Dropdown trigger={current && !disabled ? ["contextMenu"] : []} menu={current ? menu(current) : undefined}>
		<Popover trigger="click" open={open && !disabled} onOpenChange={next => {setOpen(next); setFilter("");}}
			placement="bottomLeft" arrow={false} destroyOnHidden content={content}>
			<button type="button" className="git-scope-picker" disabled={disabled} aria-label={`${label} ${value}`} aria-expanded={open && !disabled}>
				{icon}
				<strong title={value}>{value}</strong>
				<CaretDownOutlined aria-hidden style={{fontSize: token.fontSizeIcon, color: token.colorTextQuaternary}}/>
			</button>
		</Popover>
	</Dropdown>;
}
