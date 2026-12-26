import type {ComponentProps, ReactNode} from "react";
import {Button, Input, type ButtonProps} from "antd";
import {
	AimOutlined, ArrowsAltOutlined, CopyOutlined, DeleteOutlined, EditOutlined, ExportOutlined,
	ImportOutlined, InfoCircleOutlined, MoreOutlined, PlusOutlined, ProfileOutlined, ReloadOutlined,
	SearchOutlined, SettingOutlined, ShrinkOutlined
} from "@ant-design/icons";
import "./PanelControls.css";

const actions = {
	refresh: [ReloadOutlined, "刷新"],
	batch: [ProfileOutlined, "批量操作"],
	add: [PlusOutlined, "添加"],
	collapse: [ShrinkOutlined, "全部收起"],
	expand: [ArrowsAltOutlined, "全部展开"],
	locate: [AimOutlined, "定位当前项"],
	edit: [EditOutlined, "编辑"],
	delete: [DeleteOutlined, "删除"],
	info: [InfoCircleOutlined, "连接信息"],
	more: [MoreOutlined, "更多操作"],
	settings: [SettingOutlined, "设置"],
	search: [SearchOutlined, "搜索"],
	copy: [CopyOutlined, "复制"],
	import: [ImportOutlined, "导入"],
	export: [ExportOutlined, "导出"]
} as const;

type ActionProps = ButtonProps & {action: keyof typeof actions; label?: string};

export function ActionButton({action, label, className = "", ...props}: ActionProps) {
	const [Icon, defaultLabel] = actions[action];
	const text = label ?? props.title ?? defaultLabel;
	return <Button type={action === "add" ? "primary" : action === "refresh" ? "text" : "default"}
		danger={action === "delete"} title={text} aria-label={text}
		size="small" icon={<Icon />} className={`panel-action ${className}`} {...props} />;
}

export function PanelHeader({title, children}: {title: ReactNode; children: ReactNode}) {
	return <div className="panel-heading">
		<strong>{title}</strong>
		<div className="panel-actions">{children}</div>
	</div>;
}

export function PanelSearch(props: ComponentProps<typeof Input>) {
	return <div className="panel-search">
		<Input size="small" allowClear prefix={<SearchOutlined />} maxLength={128} {...props} />
	</div>;
}

type PanelProps = {
	title: string;
	actions: ReactNode;
	search: ReactNode;
	children: ReactNode;
	className?: string;
	"aria-label"?: string;
};

export function ConnectionPanel({title, actions, search, children, className = "", ...props}: PanelProps) {
	return <aside className={`connection-panel ${className}`} aria-label={title} {...props}>
		<PanelHeader title={title}>{actions}</PanelHeader>
		{search}
		{children}
	</aside>;
}
