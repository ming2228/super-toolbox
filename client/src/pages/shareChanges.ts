import type {ResourceShare} from "../http/accounts";

export const featureByKind = {mysql: "database-manager", redis: "redis", cos: "tencent-cos"};
export type Resource = Pick<ResourceShare, "kind" | "resourceId">;
export type Recipient = {to?: string; roleId?: string; features: string[]};
export type Change = Resource & {to?: string; roleId?: string; delegate: boolean | null};

export function revoke({kind, resourceId, to, roleId}: ResourceShare): Change {
	return {kind, resourceId, ...(roleId ? {roleId} : {to}), delegate: null};
}

export function key({kind, resourceId, roleId, to}: Omit<Change, "delegate">) {
	return JSON.stringify([kind, resourceId, roleId, to]);
}

type Cell = {target: Omit<Change, "delegate">; original: boolean | null; value: boolean | null};
export function shareMatrix(sent: ResourceShare[], recipients: Recipient[], changes: Change[]) {
	const original = new Map(sent.map(s => [key(revoke(s)), s.delegate]));
	const edits = new Map(changes.map(c => [key(c), c.delegate]));
	return ({kind, resourceId}: Resource): Cell[] => recipients
		.filter(r => r.features.includes(featureByKind[kind]))
		.map(({to, roleId}) => {
			const target = {kind, resourceId, to, roleId};
			const id = key(target);
			const before = original.get(id) ?? null;
			return {target, original: before, value: edits.has(id) ? edits.get(id)! : before};
		});
}

export function selection(cells: Cell[], delegate = false) {
	const values = delegate ? cells.filter(c => c.value !== null) : cells;
	const count = values.filter(c => delegate ? c.value : c.value !== null).length;
	return {disabled: !values.length, checked: !!count && count === values.length,
		indeterminate: !!count && count < values.length};
}

export function update(changes: Change[], cells: Cell[], checked: boolean, delegate = false) {
	const result = new Map(changes.map(c => [key(c), c]));
	for (const {target, original, value} of cells) {
		if (delegate && value === null) continue;
		// Selecting a mixed group preserves existing delegation and adds use-only grants.
		const next = delegate ? checked : checked ? value ?? false : null;
		if (next === original) result.delete(key(target));
		else result.set(key(target), {...target, delegate: next});
	}
	return [...result.values()];
}

export function roleChanges(sent: ResourceShare[], features: string[], changes: Change[]) {
	const allowed = (item: Resource) => features.includes(featureByKind[item.kind]);
	return [...changes.filter(allowed), ...sent.filter(s => !allowed(s)).map(revoke)]
		.map(({kind, resourceId, delegate}) => ({kind, resourceId, delegate}));
}
