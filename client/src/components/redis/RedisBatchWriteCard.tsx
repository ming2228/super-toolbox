import {checkedScore, scoreText} from "../../utils/redisPrecision.ts";
import {useState} from "react";
import {Button, Card, Flex, Input, InputNumber, Select, Space, Tag, Typography, message} from "antd";
import {MinusCircleOutlined} from "@ant-design/icons";
import {
	addHashFieldDraft,
	addListItemDraft,
	addSetMemberDraft,
	addZSetMemberDraft,
	type HashFieldDraft,
	type ListItemDraft,
	type RedisBatchWriteCardInput,
	type ZSetItemDraft
} from "../../utils/redisBatchForm.ts";

const {Text} = Typography;

const KEY_TYPE_OPTIONS: {value: RedisTool.KeyType; label: string}[] = [
	{value: "string", label: "string"},
	{value: "hash", label: "hash"},
	{value: "list", label: "list"},
	{value: "set", label: "set"},
	{value: "zset", label: "zset"}
];

function nextDraftId(ids: number[]): number {
	return Math.max(0, ...ids) + 1;
}

function warnAddFailure(result: {ok: false; message?: string}): void {
	if (result.message) message.warning(result.message);
}

function HashDraftEditor({
	fields,
	onChange
}: {
	fields: HashFieldDraft[];
	onChange: (next: HashFieldDraft[]) => void;
}) {
	const [field, setField] = useState("");
	const [value, setValue] = useState("");

	const add = () => {
		const result = addHashFieldDraft(fields, field, value, nextDraftId(fields.map((item) => item.id)));
		if (!result.ok) {
			warnAddFailure(result);
			return;
		}
		onChange(result.next);
		setField("");
		setValue("");
	};

	return (
		<Flex vertical gap={8}>
			<Space wrap>
				<Input
					placeholder="field"
					value={field}
					onChange={(e) => setField(e.target.value)}
					onPressEnter={add}
					style={{width: 140}}
				/>
				<Input
					placeholder="value"
					value={value}
					onChange={(e) => setValue(e.target.value)}
					onPressEnter={add}
					style={{width: 200}}
				/>
				<Button type="primary" onClick={add}>
					添加字段
				</Button>
			</Space>
			{fields.map((item) => (
				<Flex key={item.id} align="center" gap={8}>
					<Text code>{item.field}</Text>
					<Text ellipsis style={{flex: 1, minWidth: 0}}>
						{item.value}
					</Text>
					<Button
						type="text"
						danger
						icon={<MinusCircleOutlined />}
						onClick={() => onChange(fields.filter((row) => row.id !== item.id))}
					/>
				</Flex>
			))}
		</Flex>
	);
}

function ListDraftEditor({
	items,
	onChange
}: {
	items: ListItemDraft[];
	onChange: (next: ListItemDraft[]) => void;
}) {
	const [value, setValue] = useState("");

	const add = () => {
		const result = addListItemDraft(items, value, nextDraftId(items.map((item) => item.id)));
		if (!result.ok) {
			warnAddFailure(result);
			return;
		}
		onChange(result.next);
		setValue("");
	};

	return (
		<Flex vertical gap={8}>
			<Space wrap>
				<Input
					placeholder="元素"
					value={value}
					onChange={(e) => setValue(e.target.value)}
					onPressEnter={add}
					style={{width: 240}}
				/>
				<Button type="primary" onClick={add}>
					添加
				</Button>
			</Space>
			{items.map((item, index) => (
				<Flex key={item.id} align="center" gap={8}>
					<Text code>[{index}]</Text>
					<Text ellipsis style={{flex: 1, minWidth: 0}}>
						{item.value}
					</Text>
					<Button
						type="text"
						danger
						icon={<MinusCircleOutlined />}
						onClick={() => onChange(items.filter((row) => row.id !== item.id))}
					/>
				</Flex>
			))}
		</Flex>
	);
}

function SetDraftEditor({members, onChange}: {members: string[]; onChange: (next: string[]) => void}) {
	const [member, setMember] = useState("");

	const add = () => {
		const result = addSetMemberDraft(members, member);
		if (!result.ok) {
			warnAddFailure(result);
			return;
		}
		onChange(result.next);
		setMember("");
	};

	return (
		<Flex vertical gap={8}>
			<Space wrap>
				{members.map((item) => (
					<Tag key={item} closable onClose={() => onChange(members.filter((m) => m !== item))}>
						{item}
					</Tag>
				))}
			</Space>
			<Space>
				<Input
					placeholder="成员"
					value={member}
					onChange={(e) => setMember(e.target.value)}
					onPressEnter={add}
				/>
				<Button type="primary" onClick={add}>
					添加
				</Button>
			</Space>
		</Flex>
	);
}

function ZSetDraftEditor({
	items,
	onChange
}: {
	items: ZSetItemDraft[];
	onChange: (next: ZSetItemDraft[]) => void;
}) {
	const [member, setMember] = useState("");
	const [score, setScore] = useState("0");

	const add = () => {
		let numeric: number;
		try { numeric = checkedScore(score); }
		catch (error) { message.error((error as Error).message); return; }
		const result = addZSetMemberDraft(
			items,
			member,
			numeric,
			nextDraftId(items.map((item) => item.id))
		);
		if (!result.ok) {
			warnAddFailure(result);
			return;
		}
		onChange(result.next);
		setMember("");
		setScore("0");
	};

	return (
		<Flex vertical gap={8}>
			<Space wrap>
				<Input
					style={{width: 120}}
					placeholder="score"
					value={score}
					onChange={(v) => setScore(v.target.value)}
				/>
				<Input
					placeholder="member"
					value={member}
					onChange={(e) => setMember(e.target.value)}
					onPressEnter={add}
					style={{width: 200}}
				/>
				<Button type="primary" onClick={add}>
					添加
				</Button>
			</Space>
			{items.length > 0 && (
				<Flex align="center" gap={8}>
					<Text type="secondary" style={{width: 72}}>
						score
					</Text>
					<Text type="secondary">member</Text>
				</Flex>
			)}
			{items.map((item) => (
				<Flex key={item.id} align="center" gap={8}>
					<Text code style={{width: 72}}>
						{scoreText(item.score)}
					</Text>
					<Text ellipsis style={{flex: 1, minWidth: 0}}>
						{item.member}
					</Text>
					<Button
						type="text"
						danger
						icon={<MinusCircleOutlined />}
						onClick={() => onChange(items.filter((row) => row.id !== item.id))}
					/>
				</Flex>
			))}
		</Flex>
	);
}

interface Props {
	card: RedisBatchWriteCardInput;
	onChange: (card: RedisBatchWriteCardInput) => void;
	onRemove: () => void;
}

export default function RedisBatchWriteCard({card, onChange, onRemove}: Props) {
	const patchDrafts = (patch: Partial<RedisBatchWriteCardInput["drafts"]>) => {
		onChange({...card, drafts: {...card.drafts, ...patch}});
	};

	return (
		<Card size="small" className="redis-batch-write-card">
			<Flex align="center" gap={8} wrap="wrap">
				<Input
					placeholder="key"
					value={card.key}
					onChange={(e) => onChange({...card, key: e.target.value})}
					style={{width: 180}}
				/>
				<Select
					value={card.type}
					options={KEY_TYPE_OPTIONS}
					style={{width: 110}}
					onChange={(type) => onChange({...card, type})}
				/>
				<InputNumber
					min={0}
					placeholder="ttl"
					style={{width: 100}}
					value={card.ttl}
					onChange={(ttl) =>
						onChange({...card, ttl: typeof ttl === "number" ? ttl : undefined})
					}
				/>
				<Button type="text" danger icon={<MinusCircleOutlined />} onClick={onRemove} />
			</Flex>
			<div className="redis-batch-write-card__body">
				{card.type === "string" && (
					<Input.TextArea
						rows={2}
						value={card.drafts.string}
						onChange={(e) => patchDrafts({string: e.target.value})}
					/>
				)}
				{card.type === "hash" && (
					<HashDraftEditor fields={card.drafts.hash} onChange={(hash) => patchDrafts({hash})} />
				)}
				{card.type === "list" && (
					<ListDraftEditor items={card.drafts.list} onChange={(list) => patchDrafts({list})} />
				)}
				{card.type === "set" && (
					<SetDraftEditor members={card.drafts.set} onChange={(set) => patchDrafts({set})} />
				)}
				{card.type === "zset" && (
					<ZSetDraftEditor items={card.drafts.zset} onChange={(zset) => patchDrafts({zset})} />
				)}
			</div>
		</Card>
	);
}
