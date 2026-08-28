import {Flex, Typography} from "antd";
import type {HttpActualRequest} from "../../http/httpClient.ts";
import {formatActualRequest} from "./formatActualRequest.ts";

const {Paragraph, Text} = Typography;

export function ActualRequestPanel({req}: {req: HttpActualRequest}) {
	const raw = formatActualRequest(req);
	const headerLines = Object.entries(req.headers)
		.map(([key, value]) => `${key}: ${value}`)
		.join("\n");
	return (
		<div>
			<Flex justify="space-between" align="center" style={{marginBottom: 8}}>
				<Text strong>{req.method}</Text>
			</Flex>
			<Paragraph copyable={{text: req.url}} className="http-client-pre">
				{req.url}
			</Paragraph>
			<Text type="secondary">请求头</Text>
			<pre className="http-client-pre">{headerLines || "—"}</pre>
			<Text type="secondary">请求体</Text>
			<Paragraph copyable={req.body ? {text: req.body} : false} className="http-client-pre">
				{req.body || "（无请求体）"}
			</Paragraph>
			<Text type="secondary">原始报文</Text>
			<Paragraph copyable={{text: raw}} className="http-client-pre">
				{raw}
			</Paragraph>
		</div>
	);
}
