import {useEffect, useState} from "react";
import {Alert, Button, Card, Flex, Spin, Typography} from "antd";
import {envApi, type EnvState} from "../../http/runnerEnvironment";
import EnvironmentDialog, {toolNames} from "./EnvironmentDialog";

export default function EnvironmentSettings() {
	const [state, setState] = useState<EnvState>();
	const [error, setError] = useState("");
	const [editing, setEditing] = useState(false);
	const [retry, setRetry] = useState(0);
	const running = state?.job?.status === "running";

	useEffect(() => {
		if (state && !running) return;
		let stale = false;
		const timer = window.setTimeout(async () => {
			const response = await envApi.list();
			if (stale) return;
			if (response.success) {
				setState(response.result);
				setError("");
			} else setError(response.message || "无法读取下载目录");
		}, state ? 2000 : 0);
		return () => {stale = true; window.clearTimeout(timer);};
	}, [state, running, retry]);

	return <Card title="JDK 与 Maven 下载目录" extra={<Button disabled={!state || running}
		onClick={() => setEditing(true)}>设置目录</Button>}>
		<Flex vertical gap={10} style={{overflowWrap: "anywhere"}}>
			{error && <Alert showIcon type="error" title={error}
				action={<Button size="small" onClick={() => setRetry(value => value + 1)}>重试</Button>} />}
			{!state && !error && <Spin />}
			{state && <>
				{(["jdk", "maven"] as const).map(kind => <Flex key={kind} gap={8}>
					<Typography.Text strong style={{minWidth: 60}}>{toolNames[kind]}</Typography.Text>
					<Typography.Text copyable>{kind === "jdk" ? state.jdkDir : state.mavenDir}</Typography.Text>
				</Flex>)}
				<Typography.Text type="secondary">{running ? "请等待当前环境任务结束后再修改目录。" : "更改目录只影响后续下载。请在「项目运行」中管理工具。"}</Typography.Text>
				{editing && <EnvironmentDialog state={state} kind="jdk" dialog={{action: "settings"}} canBrowse
					onClose={() => setEditing(false)} onChange={setState} />}
			</>}
		</Flex>
	</Card>;
}
