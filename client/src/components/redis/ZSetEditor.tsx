import {useCallback, useEffect, useRef, useState} from "react";
import {message} from "antd";
import {redis} from "../../http";
import JsonPreviewModal from "./JsonPreviewModal.tsx";
import RedisCollectionEditor from "./RedisCollectionEditor.tsx";
import ZSetEditModal from "./ZSetEditModal.tsx";
import {ZSetFieldAddRow, ZSetFieldTable} from "./zsetFieldTable.tsx";

interface Props {
	connectionId: string;
	redisKey: string;
	value: {member: string; score: number}[];
	readOnly?: boolean;
	onRefresh: () => void;
	withVaultUnlock?: (action: () => void | Promise<void>) => Promise<boolean>;
}

export default function ZSetEditor({connectionId, redisKey, value, readOnly, onRefresh, withVaultUnlock}: Props) {
	const valueRef = useRef<Record<string, string>>({});
	const scoresRef = useRef<Record<string, number>>({});

	useEffect(() => {
		const texts: Record<string, string> = {};
		const scores: Record<string, number> = {};
		for (const row of value) {
			texts[row.member] = row.member;
			scores[row.member] = row.score;
		}
		valueRef.current = texts;
		scoresRef.current = scores;
	}, [value]);

	const [editMember, setEditMember] = useState<string | null>(null);
	const [previewMember, setPreviewMember] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	const upsertMember = useCallback(
		async (member: string, score: number) => {
			const run = async () => {
				const res = await redis.upsertZSetMember(connectionId, {key: redisKey, member, score});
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

	const removeMember = useCallback(
		async (member: string) => {
			const run = async () => {
				const res = await redis.deleteZSetMember(connectionId, {key: redisKey, member});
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

	const submitEdit = async (nextMember: string, score: number) => {
		if (!editMember) return;
		setSaving(true);
		try {
			const run = async () => {
				if (nextMember !== editMember) {
					const del = await redis.deleteZSetMember(connectionId, {key: redisKey, member: editMember});
					if (del.code !== 200) {
						message.error(del.message);
						throw new Error(del.message);
					}
				}
				const res = await redis.upsertZSetMember(connectionId, {key: redisKey, member: nextMember, score});
				if (res.code === 200) {
					message.success("已保存");
					onRefresh();
				} else {
					message.error(res.message);
					throw new Error(res.message);
				}
			};
			if (withVaultUnlock) await withVaultUnlock(run);
			else await run();
		} catch {
			throw new Error("save failed");
		} finally {
			setSaving(false);
		}
	};

	const openEdit = useCallback((member: string) => setEditMember(member), []);
	const openPreview = useCallback((member: string) => setPreviewMember(member), []);

	return (
		<>
			<RedisCollectionEditor
				footer={<ZSetFieldAddRow readOnly={readOnly} onAdd={upsertMember} />}
			>
				{(scrollY) => (
					<ZSetFieldTable
						rows={value}
						readOnly={readOnly}
						scrollY={scrollY}
						onEdit={openEdit}
						onPreviewJson={openPreview}
						onDelete={removeMember}
					/>
				)}
			</RedisCollectionEditor>

			{editMember && !readOnly && (
				<ZSetEditModal
					key={editMember}
					member={editMember}
					valueRef={valueRef}
					scoresRef={scoresRef}
					confirmLoading={saving}
					onSave={submitEdit}
					onClose={() => setEditMember(null)}
				/>
			)}
			{previewMember && (
				<JsonPreviewModal
					key={previewMember}
					itemKey={previewMember}
					valueRef={valueRef}
					onClose={() => setPreviewMember(null)}
				/>
			)}
		</>
	);
}
