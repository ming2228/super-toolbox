import {checkedScore, scoreText} from "../../utils/redisPrecision.ts";
import {useRef, useState} from "react";
import {Input, message, Modal, Space, Typography} from "antd";

interface Props {
	member: string;
	scoresRef: React.RefObject<Record<string, number>>;
	valueRef: React.RefObject<Record<string, string>>;
	confirmLoading: boolean;
	onSave: (member: string, score: number) => void | Promise<void>;
	onClose: () => void;
}

export default function ZSetEditModal({
	member,
	scoresRef,
	valueRef,
	confirmLoading,
	onSave,
	onClose
}: Props) {
	const areaRef = useRef<HTMLTextAreaElement>(null);
	const [open, setOpen] = useState(true);
	const [score, setScore] = useState(() => scoreText(scoresRef.current[member] ?? 0));
	const initialMember = valueRef.current[member] ?? member;

	const requestClose = () => setOpen(false);

	const handleOk = async () => {
		const nextMember = areaRef.current?.value ?? "";
		let numeric: number;
		try { numeric = checkedScore(score); }
		catch (error) { message.error((error as Error).message); return; }
		try {
			await onSave(nextMember, numeric);
		} catch {
			return;
		}
		setOpen(false);
	};

	return (
		<Modal
			open={open}
			title={`编辑成员：${member}`}
			okText="保存"
			cancelText="取消"
			confirmLoading={confirmLoading}
			onOk={() => void handleOk()}
			onCancel={requestClose}
			afterOpenChange={(visible) => {
				if (!visible) onClose();
			}}
		>
			<Space orientation="vertical" style={{width: "100%"}} size="middle">
				<div>
					<Typography.Text type="secondary">Member</Typography.Text>
					<Input value={member} disabled />
				</div>
				<div>
					<Typography.Text type="secondary">Score</Typography.Text>
					<Input
						style={{width: "100%"}}
						value={score}
						onChange={(v) => setScore(v.target.value)}
					/>
				</div>
				<div>
					<Typography.Text type="secondary">内容</Typography.Text>
					<textarea
						ref={areaRef}
						defaultValue={initialMember}
						rows={14}
						spellCheck={false}
						style={{
							width: "100%",
							boxSizing: "border-box",
							padding: "8px 11px",
							fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
							fontSize: 13,
							lineHeight: 1.5,
							borderRadius: 6,
							border: "1px solid #424242",
							background: "#141414",
							color: "rgba(255,255,255,0.85)",
							resize: "vertical"
						}}
					/>
				</div>
			</Space>
		</Modal>
	);
}
