import {useCallback, useRef, useState} from "react";
import {message} from "antd";
import {redis} from "../../http";
import HashEditModal from "./HashEditModal.tsx";
import JsonPreviewModal from "./JsonPreviewModal.tsx";
import RedisCollectionEditor from "./RedisCollectionEditor.tsx";
import {HashFieldAddRow, HashFieldTable} from "./hashFieldTable.tsx";

interface Props {
	connectionId: string;
	redisKey: string;
	value: Record<string, string>;
	readOnly?: boolean;
	onRefresh: () => void;
	withVaultUnlock?: (action: () => void | Promise<void>) => Promise<boolean>;
}

export default function HashEditor({connectionId, redisKey, value, readOnly, onRefresh, withVaultUnlock}: Props) {
	const valueRef = useRef(value);
	valueRef.current = value;

	const [editField, setEditField] = useState<string | null>(null);
	const [previewField, setPreviewField] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	const saveField = useCallback(
		async (field: string, val: string) => {
			const run = async () => {
				const res = await redis.upsertHashField(connectionId, {key: redisKey, field, value: val});
				if (res.code === 200) {
					message.success("已保存");
					onRefresh();
				} else message.error(res.message);
			};
			if (withVaultUnlock) await withVaultUnlock(run);
			else await run();
		},
		[connectionId, redisKey, onRefresh, withVaultUnlock]
	);

	const removeField = useCallback(
		async (field: string) => {
			const run = async () => {
				const res = await redis.deleteHashField(connectionId, {key: redisKey, field});
				if (res.code === 200) {
					message.success("已删除");
					onRefresh();
				} else message.error(res.message);
			};
			if (withVaultUnlock) await withVaultUnlock(run);
			else await run();
		},
		[connectionId, redisKey, onRefresh, withVaultUnlock]
	);

	const submitEdit = async (draft: string) => {
		if (!editField) return;
		setSaving(true);
		try {
			await saveField(editField, draft);
		} finally {
			setSaving(false);
		}
	};

	const openEdit = useCallback((field: string) => setEditField(field), []);
	const openPreview = useCallback((field: string) => setPreviewField(field), []);

	return (
		<>
			<RedisCollectionEditor
				footer={<HashFieldAddRow readOnly={readOnly} onAdd={saveField} />}
			>
				{(scrollY) => (
					<HashFieldTable
						value={value}
						readOnly={readOnly}
						scrollY={scrollY}
						onEdit={openEdit}
						onPreviewJson={openPreview}
						onDelete={removeField}
					/>
				)}
			</RedisCollectionEditor>

			{editField && !readOnly && (
				<HashEditModal
					key={editField}
					field={editField}
					valueRef={valueRef}
					confirmLoading={saving}
					onSave={submitEdit}
					onClose={() => setEditField(null)}
				/>
			)}
			{previewField && (
				<JsonPreviewModal
					key={previewField}
					itemKey={previewField}
					valueRef={valueRef}
					onClose={() => setPreviewField(null)}
				/>
			)}
		</>
	);
}
