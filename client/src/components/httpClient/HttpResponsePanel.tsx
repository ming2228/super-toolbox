import type {ReactNode} from "react";
import {Descriptions, Empty, Flex, Tabs} from "antd";
import type {HttpSendResult} from "../../http/httpClient.ts";
import {ActualRequestPanel} from "./ActualRequestPanel.tsx";
import {NestedSendList} from "./NestedSendList.tsx";
import {ResponseBodyView} from "./ResponseBodyView.tsx";
export function HttpResponsePanel({response: input,saveAction,resetKey}: {response: Partial<HttpSendResult>;saveAction?:ReactNode;resetKey?:string|number}) {
 const response = {tests: [], logs: [], ...input};
 return (							<>
								<Flex className="http-client-response-head" justify="space-between" align="center">
									<Descriptions size="small" column={3} style={{flex: 1}}>
										<Descriptions.Item label="Status">{response.status ?? "—"}</Descriptions.Item>
										<Descriptions.Item label="Time">{response.durationMs ?? "—"} ms</Descriptions.Item>
										<Descriptions.Item label="Truncated">{response.truncated ? "yes" : "no"}</Descriptions.Item>
									</Descriptions>
									{saveAction}
								</Flex>
								<Tabs
									key={resetKey}
									size="small"
									className="http-client-response-tabs"
									defaultActiveKey="body"
									items={[
										{
											key: "body",
											label: "Body",
											children: (
												<div className="http-client-response-pane http-client-response-pane-body">
													<ResponseBodyView body={response.body ?? ""} />
												</div>
											)
										},
										{
											key: "headers",
											label: "Headers",
											children: (
												<div className="http-client-response-pane">
													<pre className="http-client-code-block">
														{JSON.stringify(response.headers, null, 2)}
													</pre>
												</div>
											)
										},
										{
											key: "assert",
											label: `断言${response.tests.length ? ` (${response.tests.length})` : ""}`,
											children: (
												<div className="http-client-response-pane">
													{response.tests.length > 0 ? (
														<ul>
															{response.tests.map((t, i) => (
																<li key={i}>
																	{t.passed ? "✓" : "✗"} {t.name}
																	{t.error ? ` — ${t.error}` : ""}
																</li>
															))}
														</ul>
													) : (
														<Empty description="暂无断言结果" />
													)}
												</div>
											)
										},
										{
											key: "print",
											label: `打印${response.logs.length ? ` (${response.logs.length})` : ""}`,
											children: (
												<div className="http-client-response-pane">
													<pre className="http-client-code-block">
														{response.logs.length
															? response.logs.join("\n")
															: "暂无打印。可用前置/后置的「添加打印」输出调试文本，或在「发送请求」步骤里打印接口结果，也可在脚本中使用 pm.console.log。"}
													</pre>
												</div>
											)
										},
										{
											key: "actual",
											label: "实际请求",
											children: (
												<div className="http-client-response-pane">
													{response.actualRequest ? (
														<ActualRequestPanel req={response.actualRequest} />
													) : (
														<Empty description="无实际请求数据" />
													)}
												</div>
											)
										},
										...(response.preRequests?.length
											? [
													{
														key: "preRequests",
														label: `前置请求 (${response.preRequests.length})`,
														children: (
															<div className="http-client-response-pane">
																<NestedSendList items={response.preRequests} />
															</div>
														)
													}
												]
											: []),
										...(response.postRequests?.length
											? [
													{
														key: "postRequests",
														label: `后置请求 (${response.postRequests.length})`,
														children: (
															<div className="http-client-response-pane">
																<NestedSendList items={response.postRequests} />
															</div>
														)
													}
												]
											: [])
									]}
								/>
							</>);
}
