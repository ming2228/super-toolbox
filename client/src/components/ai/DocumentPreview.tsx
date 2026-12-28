import {useEffect, useState} from "react";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import math from "remark-math";

function MathImage({source}: {source: string}) {
	const [url, setUrl] = useState("");
	useEffect(() => {
		let active = true;
		setUrl("");
		void import("./formula").then(({renderFormula}) => {
			if (active) setUrl("data:image/svg+xml;charset=utf-8," + encodeURIComponent(renderFormula(source).svg));
		}).catch(() => { /* Keep the source visible for unsupported TeX. */ });
		return () => { active = false; };
	}, [source]);
	return url ? <img src={url} alt={source} /> : <code>{source}</code>;
}

export default function DocumentPreview({text}: {text: string}) {
	return <article className="ai-document">
		<Markdown remarkPlugins={[gfm, math]} components={{
			img: ({alt}) => <span>{alt}</span>,
			a: ({children}) => <span>{children}</span>,
			code: ({className, children}) => className?.includes("language-math")
				? <MathImage source={String(children)} /> : <code>{children}</code>,
		}}>{text}</Markdown>
	</article>;
}
