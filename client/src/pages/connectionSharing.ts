import {useContext, useEffect, useRef} from "react";
import {useNavigate} from "react-router-dom";
import type {ResourceKind} from "../http/accounts";
import {CanReceiveSharesContext, useKeepAliveActive} from "../layout/keepAliveActive";

export type Connection = {
	id: string;
	name: string;
	shared?: boolean;
	sharedBy?: string;
	canDelegate?: boolean;
};

export function sharedName(item: Connection) {
	return item.shared ? `${item.name} · 来自 ${item.sharedBy ?? "上级"}` : item.name;
}

export const isReceived = (item: Connection) => !!item.shared;
export const canShare = (item: Connection) => !item.shared || !!item.canDelegate;

export function useConnectionSharing(kind: ResourceKind) {
	const navigate = useNavigate();
	const open = (item: Connection) => navigate("/accounts", {state: {share: {kind, resourceId: item.id}}});
	const label = (item: Connection) => item.shared ? "转共享" : "共享连接";
	return {
		open, label, canShare, received: isReceived,
		menuItem: (item: Connection) => !canShare(item) ? null : {key: "share", label: label(item), onClick: () => open(item)}
	};
}

export function useRefreshOnReturn(refresh: () => Promise<unknown>) {
	const active = useKeepAliveActive();
	const canReceive = useContext(CanReceiveSharesContext);
	const previous = useRef(active);
	useEffect(() => {
		if (canReceive && active && !previous.current) void refresh();
		previous.current = active;
	}, [active, canReceive, refresh]);
}
