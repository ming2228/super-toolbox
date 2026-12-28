import {useEffect, useState, type ReactNode} from "react";
import {Button, Tag, Divider, Dropdown, Input, Popover, theme, Tooltip, Typography, type MenuProps} from "antd";
import {CaretDownOutlined, CheckOutlined, LinkOutlined, RightOutlined, SearchOutlined} from "@ant-design/icons";
import {remoteGroups, type RemoteBranch} from "./gitBranchPicker.ts";

type Choice = {key: string; name: string; detail?: string; upstream?: string};
type Action = {label: string; icon: ReactNode; run: () => void; disabled?: boolean; danger?: boolean};

type Props = {
	label: string;
	value: string;
	icon: ReactNode;
	selected?: string | null;
	options: Choice[];
	remoteBranches?: RemoteBranch[];
	remoteContextItems?: (item: RemoteBranch, closePicker: () => void) => NonNullable<MenuProps["items"]>;
	onOpenChange?: (visible: boolean) => void;
	onRemoteSelect?: (item: RemoteBranch) => void;
	disabled?: boolean;
	selectionDisabled?: boolean;
	badge?: string;
	shortcuts?: {title:string; items:{name:string; detail?:string; disabled?:boolean; run:()=>void}[]}[];
	footer?: ReactNode;
	actions: Action[];
	onSelect: (key: string) => void;
	contextItems: (item: Choice, closePicker: () => void) => NonNullable<MenuProps["items"]>;
};

export default function GitScopePicker({label, value, badge, shortcuts, icon, selected, options, remoteBranches, remoteContextItems, onOpenChange, onRemoteSelect, disabled, selectionDisabled, footer, actions, onSelect, contextItems}: Props) {
	const {token} = theme.useToken();
	const [open, setOpen] = useState(false);
	const [context, setContext] = useState<Choice | RemoteBranch>();
	useEffect(() => {
		if (!open) setContext(undefined);
	}, [open]);
	useEffect(() => {
		if (!open || !onOpenChange) return;
		onOpenChange(true);
		return () => onOpenChange(false);
	}, [open, onOpenChange]);
	const [filter, setFilter] = useState("");
	const [collapsed, setCollapsed] = useState<string[]>([]);
	const groups = remoteGroups(open && remoteBranches ? remoteBranches : [], filter);
	const hasOptions = options.length > 0 || !!remoteBranches?.length;
	const matches = options.filter(item =>
		[item.name, item.detail].some(text => text?.toLowerCase().includes(filter.trim().toLowerCase()))
	);
	const choose = (key: string) => {
		if (selectionDisabled) return;
		setOpen(false);
		onSelect(key);
	};
	const chooseRemote = (item: RemoteBranch) => {
		if (selectionDisabled) return;
		setOpen(false);
		onRemoteSelect?.(item);
	};
	const current = options.find(item => item.key === selected);
	const menu = (item: Choice) => ({items: [
		{key: "title", label: item.name, disabled: true},
		...contextItems(item, () => setOpen(false))
	]});
	// Anchor one menu outside the scrolling rows. Scroll restoration in a long
	// list must not dismiss the menu or switch its action to a different row.
	const contextMenu = context && "remote" in context ? {items: [
		{key:"title", label:context.remote + "/" + context.branch, disabled:true},
		...(remoteContextItems?.(context, () => setOpen(false)) ?? [])
	]} : context ? menu(context) : {items: []};
	const content = <div className="git-picker-menu">
		{shortcuts?.map(group => <div className="git-picker-options git-picker-shortcuts" key={group.title}>
			<Typography.Text className="git-picker-section" type="secondary">{group.title}</Typography.Text>
			{group.items.map(item => <Button key={item.name} type="text" block disabled={item.disabled}
				onClick={() => {setOpen(false); item.run();}}>
				<span className="git-picker-text" title={item.name}>
					<span>{item.name}</span>
					{item.detail && <Typography.Text type="secondary">{item.detail}</Typography.Text>}
				</span>
			</Button>)}
		</div>)}
		{open && hasOptions && <>
			<Input autoFocus allowClear prefix={<SearchOutlined/>} placeholder={label === "当前仓库" ? "搜索仓库或路径" : "搜索本地或远端分支"}
				value={filter} onChange={e => {setFilter(e.target.value); setCollapsed([]);}}
				onPressEnter={e => {
					if (e.nativeEvent.isComposing) return;
					if (!groups.size && matches.length === 1) choose(matches[0].key);
					if (!matches.length && groups.size === 1) {
						const [group] = groups.values();
						if (group.length === 1 && !collapsed.includes(group[0].remote)) chooseRemote(group[0]);
					}
				}}/>
			<Dropdown trigger={["contextMenu"]} open={!!context} menu={contextMenu}
				onOpenChange={visible => {if (!visible) setContext(undefined);}}>
			<div className="git-picker-options" onContextMenuCapture={() => setContext(undefined)}
				onWheel={() => setContext(undefined)}>
				{remoteBranches && matches.length > 0 && <Typography.Text className="git-picker-section" type="secondary">本地分支</Typography.Text>}
				{matches.map(item => <Button key={item.key} onContextMenu={() => setContext(item)}
					type="text" block aria-disabled={selectionDisabled} aria-pressed={selected === item.key} onClick={() => choose(item.key)}>
						<span className="git-picker-text" title={item.detail || item.name}>
							<span>{item.name}</span>
							{item.detail && <Typography.Text type="secondary">{item.detail}</Typography.Text>}
						</span>
						{item.upstream && <Tooltip title={item.upstream}><LinkOutlined aria-label={`上游 ${item.upstream}`}/></Tooltip>}
						{selected === item.key && <CheckOutlined/>}
				</Button>)}
				{groups.size > 0 && <>
					{matches.length > 0 && <Divider style={{margin:"6px 0"}}/>}
					<Typography.Text className="git-picker-section" type="secondary">远端分支</Typography.Text>
					{Array.from(groups, ([name, items]) => {
						const expanded = !collapsed.includes(name);
						return <div key={name}>
							<Button type="text" block aria-expanded={expanded} icon={<RightOutlined rotate={expanded ? 90 : 0}/>}
								onClick={() => setCollapsed(expanded ? [...collapsed, name] : collapsed.filter(key => key !== name))}>
								<span className="git-picker-text"><strong title={name}>{name}</strong></span>
							</Button>
							{expanded && items.map(item => <Button key={item.branch} type="text" block className="git-picker-remote"
								onContextMenu={() => setContext(item)} aria-disabled={selectionDisabled} onClick={() => chooseRemote(item)}>
								<span className="git-picker-text"><span title={name + "/" + item.branch}>{item.branch}</span></span>
							</Button>)}
						</div>;
					})}
				</>}
				{!matches.length && !groups.size && <Typography.Text type="secondary">无匹配结果</Typography.Text>}
			</div>
			</Dropdown>
		</>}
		{footer}
		{hasOptions && <Divider style={{margin:"8px 0"}}/>}
		{actions.map(item => <Button key={item.label} type="text" block icon={item.icon} disabled={item.disabled}
			danger={item.danger} onClick={() => {setOpen(false);item.run();}}>{item.label}</Button>)}
	</div>;
	return <Dropdown trigger={current && !disabled ? ["contextMenu"] : []} menu={current ? menu(current) : undefined}>
		<Popover trigger="click" open={open && !disabled} onOpenChange={next => {setOpen(next); setFilter(""); setCollapsed([]);}}
			placement="bottomLeft" arrow={false} destroyOnHidden content={content}>
			<button type="button" className="git-scope-picker" disabled={disabled} aria-label={`${label} ${value}`} aria-expanded={open && !disabled}>
				{icon}
				<strong title={value}>{value}</strong>
				{badge && <Tag color="blue">{badge}</Tag>}
				<CaretDownOutlined aria-hidden style={{fontSize: token.fontSizeIcon, color: token.colorTextQuaternary}}/>
			</button>
		</Popover>
	</Dropdown>;
}
