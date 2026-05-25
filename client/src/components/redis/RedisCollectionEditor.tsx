import {useRef, type ReactNode} from "react";
import {useEditorTableScrollY} from "./useEditorTableScrollY.ts";

interface Props {
	children: (scrollY: number | undefined) => ReactNode;
	footer: ReactNode;
}

/** Hash / ZSet：表格占满预览区剩余高度，表体内部滚动 */
export default function RedisCollectionEditor({children, footer}: Props) {
	const wrapRef = useRef<HTMLDivElement>(null);
	const scrollY = useEditorTableScrollY(wrapRef);

	return (
		<div className="redis-collection-editor">
			<div className="redis-collection-editor__table-wrap" ref={wrapRef}>
				{children(scrollY)}
			</div>
			<div className="redis-collection-editor__footer">{footer}</div>
		</div>
	);
}
