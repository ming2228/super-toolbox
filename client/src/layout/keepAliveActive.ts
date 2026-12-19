import {createContext, useContext} from "react";

/** Pages outside KeepAlivePane (or tests) treat themselves as visible. */
export const KEEP_ALIVE_ACTIVE_DEFAULT = true;

export const CanReceiveSharesContext = createContext(false);
export const KeepAliveActiveContext = createContext(KEEP_ALIVE_ACTIVE_DEFAULT);

export function useKeepAliveActive(): boolean {
	return useContext(KeepAliveActiveContext);
}
