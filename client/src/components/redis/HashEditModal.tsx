import {useRef, useState} from "react";
import {Input, Modal, Space, Typography} from "antd";

interface Props {
	field: string;
	valueRef: React.RefObject<Record<string, string>>;
	confirmLoading: boolean;
	onSave: (value: string) => void | Promise<void>;
	onClose: () => void;
}

/** 独立弹窗 + 非受控 textarea，避免编辑大字段时拖垮整张 Hash 表 */
export default function HashEditModal({field, valueRef, confirmLoading, onSave, onClose}: Props) {
	const areaRef = useRef<HTMLTextAreaElement>(null);
	const [open, setOpen] = useState(true);
	const initialValue = valueRef.current[field] ?? "";

	const requestClose = () => setOpen(false);

	const handleOk = async () => {
		try {
			await onSave(areaRef.current?.value ?? "");
		} catch {
			return;
		}
		setOpen(false);
	};

	return (
		<Modal
			open={open}
			title={`编辑字段：${field}`}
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
					<Typography.Text type="secondary">Field</Typography.Text>
					<Input value={field} disabled />
				</div>
				<div>
					<Typography.Text type="secondary">Value</Typography.Text>
					<textarea
						ref={areaRef}
						defaultValue={initialValue}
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
