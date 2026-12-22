import type {Account, RoleItem, Snapshot} from "../http/accounts";

export function isBelow(user: Account, id: string, accounts: Map<string, Account>) {
	let parent = user.parentId ?? user.custodianId;
	while (parent) {
		if (parent === id) return true;
		const account = accounts.get(parent);
		parent = account?.parentId ?? account?.custodianId ?? null;
	}
	return false;
}

export function userOptions(accounts: Map<string, Account>, me: string, moving?: Account) {
	return [...accounts.values()].filter(user => {
		if (user.status !== "active") return false;
		if (!moving) return user.id !== me;
		return user.id !== moving.id && user.id !== moving.parentId && !isBelow(user, moving.id, accounts);
	}).map(user => ({value: user.id, label: user.username}));
}

export function grantOptions(delegable: string[]) {
	return delegable.filter(feature => feature !== "lan-share" && feature !== "server-settings" && feature !== "project-runner");
}

export type GrantFields = {
	items: RoleItem[];
	roleIds: string[];
	scope: "all" | "selected";
	kind: "role" | "direct";
	targets: string[];
};

export function initialGrant(target?: string, role?: string): GrantFields {
	return {
		scope: "selected", targets: target ? [target] : [],
		kind: role ? "role" : "direct", roleIds: role ? [role] : [], items: []
	};
}

// The form preserves selections when switching modes. Submit only the visible choice.
export function grantRequest(values: GrantFields) {
	const targets = values.scope === "all" ? null : values.targets;
	return values.kind === "role"
		? {action: "assign", targets, roleIds: values.roleIds}
		: {action: "assign", targets, items: values.items};
}

export function grantedItems(items: RoleItem[], activeFeatures?: string[]) {
	return activeFeatures ? items.filter(item => activeFeatures.includes(item.feature)) : items;
}

export function shareRecipients({users, me}: Snapshot) {
	const accounts = new Map(users.map(user => [user.id, user]));
	return users.filter(user => user.status === "active" && isBelow(user, me, accounts));
}
