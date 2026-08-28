import {useState, type JSX} from "react";
import {Button, Descriptions, Flex, Typography} from "antd";
import type {HttpNestedSend} from "../../http/httpClient.ts";
import {ActualRequestPanel} from "./ActualRequestPanel.tsx";
import {ResponseBodyView} from "./ResponseBodyView.tsx";

export function NestedSendList({items}: {items: HttpNestedSend[]}): JSX.Element {
	const [open, setOpen] = useState<Record<number, boolean>>({});
	const [trackedItems, setTrackedItems] = useState(items);
	if (trackedItems !== items) {
		setTrackedItems(items);
		setOpen({});
	}
	return (
		<div>
			{items.map((item, i) => {
				const expanded = open[i] === true;
				return (
					<div key={i} style={{marginBottom: 12}}>
						<Flex justify="space-between" align="center" gap={8}>
							<Typography.Text ellipsis style={{flex: 1}}>
								{item.actualRequest.method} {item.actualRequest.url} · {item.status}
							</Typography.Text>
							<Button type="link" size="small" onClick={() => setOpen((p) => ({...p, [i]: !p[i]}))}>
								{expanded ? "收起" : "展开"}
							</Button>
						</Flex>
						{expanded ? (
							<>
								<ActualRequestPanel req={item.actualRequest} />
								<Descriptions size="small" column={2}>
									<Descriptions.Item label="Status">{item.status}</Descriptions.Item>
									<Descriptions.Item label="Time">{item.durationMs} ms</Descriptions.Item>
								</Descriptions>
								<Typography.Text type="secondary">响应头</Typography.Text>
								<pre className="http-client-code-block">
									{JSON.stringify(item.headers, null, 2)}
								</pre>
								<Typography.Text type="secondary">响应正文</Typography.Text>
								<ResponseBodyView body={item.body} />
							</>
						) : null}
					</div>
				);
			})}
		</div>
	);
}
