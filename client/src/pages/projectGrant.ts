import type {Grant} from "../http/projectRunner";

export function toggleProject(checked: boolean): Grant | null {
	return checked ? "query" : null;
}

export function forceLabel(restarting?: boolean) {
	return restarting ? "强制停止并重启" : "强制停止";
}
