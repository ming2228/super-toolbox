import {useState, type JSX} from "react";
import {Button, Checkbox, Flex, Input, Switch, Typography} from "antd";
import type {HttpKvItem, HttpOp, HttpRequestSummary} from "../../http/httpClient.ts";
import {OpsEditor} from "./OpsPanel.tsx";
import {inheritGroupHasContent} from "./inheritSkip.ts";

export type InheritPreviewGroup = {
	id: string;
	title: string;
	blockedByAncestor: boolean;
	inherited: boolean;
	ops?: HttpOp[];
	headers?: HttpKvItem[];
	phase?: "pre" | "post";
};

export function InheritPreview(props: {
	groups: InheritPreviewGroup[];
	mode: "ops" | "headers";
	onToggle: (ancestorId: string, inherited: boolean) => void;
	disableToggle?: boolean;
	requests?: HttpRequestSummary[];
}): JSX.Element | null {
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const requests = props.requests ?? [];
	const groups = props.groups.filter((group) =>
		inheritGroupHasContent(group, props.mode === "headers" ? "headers" : (group.phase ?? "pre"))
	);
	if (groups.length === 0) return null;

	return (
		<div>
			{groups.map((group) => {
				const open = expanded[group.id] === true;
				return (
					<div
						key={group.id}
						style={{marginBottom: 12, opacity: group.inherited ? 1 : 0.45}}
					>
						<Flex justify="space-between" align="center" gap={8} style={{marginBottom: 8}}>
							<Flex gap={8} align="center" wrap>
								<Typography.Text>{group.title}</Typography.Text>
								{group.blockedByAncestor ? (
									<Typography.Text type="secondary">已被上级跳过</Typography.Text>
								) : null}
							</Flex>
							<Flex gap={8} align="center">
								<Button
									type="link"
									size="small"
									onClick={() =>
										setExpanded((prev) => ({
											...prev,
											[group.id]: !prev[group.id]
										}))
									}
								>
									{open ? "收起" : "展开"}
								</Button>
								{props.disableToggle || group.blockedByAncestor ? null : (
									<Flex gap={8} align="center">
										<Typography.Text>继承</Typography.Text>
										<Switch
											checked={group.inherited}
											onChange={(inherited) => props.onToggle(group.id, inherited)}
										/>
									</Flex>
								)}
							</Flex>
						</Flex>
						{open ? (
							props.mode === "ops" ? (
								<OpsEditor
									readOnly
									phase={group.phase ?? "pre"}
									ops={group.ops ?? []}
									onChange={() => {}}
									requests={requests}
								/>
							) : (
								<HeadersPreview items={group.headers ?? []} />
							)
						) : null}
					</div>
				);
			})}
		</div>
	);
}

function HeadersPreview({items}: {items: HttpKvItem[]}) {
	if (items.length === 0) {
		return <Typography.Text type="secondary">（无 Headers）</Typography.Text>;
	}
	return (
		<div>
			{items.map((row, i) => (
				<Flex key={i} gap={8} align="center" style={{marginBottom: 8}}>
					<Checkbox checked={row.enabled !== false} disabled />
					<Input placeholder="Key" value={row.key} disabled />
					<Input placeholder="Value" value={row.value} disabled />
				</Flex>
			))}
		</div>
	);
}
