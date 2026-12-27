import {useState} from "react";
import {Button, Flex, Modal, Typography, theme} from "antd";
import {isBuiltin, type Language} from "./scriptEngine.ts";
import {scriptDependencies, type ScriptDependency} from "./scriptApis.ts";

export default function ScriptDependencies({language}: {language: Language}) {
	const [active, setActive] = useState<ScriptDependency>();
	const {token} = theme.useToken();
	return <>
		<Flex wrap align="center" gap={4} className="json-script-dependencies" style={{background: token.colorFillAlter}}>
			<Typography.Text type="secondary">{isBuiltin(language) ? "已引入" : "依赖库（随语言加载）"}</Typography.Text>
			{scriptDependencies[language].map(item =>
				<Button key={item.name} size="small" type="link" title={"查看 " + item.name + " 用法"}
					onClick={() => setActive(item)}>{item.name}</Button>
			)}
		</Flex>
		<Modal open={!!active} centered width={620} footer={null} title={active?.name}
			onCancel={() => setActive(undefined)}
			styles={{body: {maxHeight:"65dvh", overflow:"auto"}}}>
			<Typography.Paragraph>{active?.intro}</Typography.Paragraph>
			{active?.apis.map(([signature, description, example]) =>
				<div className="json-script-api" key={signature} style={{borderColor:token.colorBorderSecondary}}>
					<Flex align="center" wrap gap={8}>
						<Typography.Text strong>{signature}</Typography.Text>
						<Typography.Text type="secondary">{description}</Typography.Text>
					</Flex>
					<Typography.Paragraph copyable={{text:example, tooltips:["复制示例","已复制"]}}>
						<code>{example}</code>
					</Typography.Paragraph>
				</div>
			)}
		</Modal>
	</>;
}
