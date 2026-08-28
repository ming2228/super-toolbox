import {asJsonViewerContent} from "./asJsonViewerContent.ts";
import {JsonReadonlyViewer} from "./JsonReadonlyViewer.tsx";

export function ResponseBodyView({body}: {body: string}) {
	const parsed = asJsonViewerContent(body);
	if (parsed.json) return <JsonReadonlyViewer text={parsed.text} />;
	return <pre className="http-client-code-block">{body || "—"}</pre>;
}
