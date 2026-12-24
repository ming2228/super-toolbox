import type {Account, Grant, RoleItem, Snapshot} from "../http/accounts";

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

export function grantOptions(me: Account) {
	return ["project-runner", "mcp-settings"].filter(feature => me.delegable.includes(feature) &&
		(feature !== "project-runner" || !!me.delegableProjectLevel));
}

export function canGrant(me: Account, items: RoleItem[]) {
	const allowed = grantOptions(me);
	return items.every(item => allowed.includes(item.feature) &&
		(item.feature !== "project-runner" || item.level !== "full" || me.delegableProjectLevel === "full"));
}

export function newGrantItem(feature: string): RoleItem {
	return feature === "project-runner" ? {feature, delegate: false, level: "query"} : {feature, delegate: false};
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

export function grantedItems(items: RoleItem[], {activeFeatures, activeProjectLevel}: Grant) {
	return items.filter(item => !activeFeatures || activeFeatures.includes(item.feature))
		.map(item => item.feature === "project-runner" && activeProjectLevel ? {...item, level: activeProjectLevel} : item);
}

export function shareRecipients({users, me}: Snapshot) {
	const accounts = new Map(users.map(user => [user.id, user]));
	return users.filter(user => user.status === "active" && isBelow(user, me, accounts));
}
