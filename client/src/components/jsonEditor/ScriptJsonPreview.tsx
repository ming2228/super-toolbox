import {exactJson} from "../../utils/exactJson.ts";
import {useEffect, useRef} from "react";
import {createJSONEditor, Mode, type MenuItem} from "vanilla-jsoneditor-cn";

export default function ScriptJsonPreview({text}: {text:string}) {
	const container = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!container.current) return;
		const editor = createJSONEditor({
			target: container.current,
			props: {
				content: {text},
				parser: exactJson,
				mode: Mode.text,
				readOnly:true,
				askToFormat:false,
				onRenderContextMenu: () => [],
				onRenderMenu: (items:MenuItem[]) => items.filter(item => item.type === "button" &&
						(item.className?.includes("jse-group-button") ||
						["jse-search","jse-expand-all","jse-collapse-all"].includes(item.className ?? "")))
			}
		});
		return () => {void editor.destroy();};
	}, [text]);
	return <div ref={container} className="json-editor-container jse-theme-dark json-script-viewer"/>;
}
