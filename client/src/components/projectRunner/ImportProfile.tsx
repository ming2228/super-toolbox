import {useEffect, useState} from "react";
import {Alert, Descriptions, Flex, InputNumber, Modal, Select, Typography} from "antd";
import {Link} from "react-router-dom";
import {runner, type EditValues, type Profile, type Project, type Workspace} from "../../http/projectRunner";
import EnvironmentCheck from "./EnvironmentCheck";
import {commandLineModes, logEncodingFields, logEncodings} from "./profileFields";

export function ProfileDetails({profile: p, readOnly = true}: {profile: Profile | Project; readOnly?: boolean}) {
	const {buildLogEncoding, runLogEncoding} = logEncodingFields(p);
	const [values, setValues] = useState<EditValues>();
	const [error, setError] = useState("");
	const id = "id" in p ? p.id : undefined;
	const revision = "revision" in p ? p.revision : undefined;
	useEffect(() => {
		if (!("id" in p)) return;
		let active = true;
		void runner.editValues(p, readOnly).then(response => {
			if (!active) return;
			if (response.success) setValues(response.result);
			else setError(response.message);
		});
		return () => {active = false;};
	}, [id, revision, readOnly]);
	function variables(names: string[], entries?: Record<string, string | null>) {
		if (!entries || !names.length) return names.join("、") || "无";
		return names.map(name => <div key={name}>{name} = {entries[name] ?? "[已隐藏]"}</div>);
	}
	return <Flex vertical gap={10} style={{overflowWrap: "anywhere"}}>
		<Descriptions bordered size="small" column={1} styles={{label: {width: 116}}} items={[
			{key: "module", label: "模块", children: p.module},
			{key: "class", label: "启动类", children: p.mainClass},
			{key: "jdk", label: "JDK 要求", children: p.jdk || "自动匹配"},
			{key: "shorten", label: "缩短命令行", children: commandLineModes[p.shortenCommandLine ?? "auto"]},
			{key: "buildLogEncoding", label: "编译日志编码", children: logEncodings[buildLogEncoding]},
			{key: "runLogEncoding", label: "运行日志编码", children: logEncodings[runLogEncoding]},
			{key: "settings", label: "Maven 设置", children: p.settings || "默认"},
			{key: "profile", label: "Maven Profile", children: p.profile || "默认"},
			{key: "spring", label: "Spring Profile", children: p.springProfile || "沿用启动参数"},
			...("id" in p ? [
				{key: "port", label: "Spring Boot 端口", children: p.port || "沿用启动参数"},
				{key: "debugPort", label: "Debug 启动端口", children: p.debugPort || "沿用普通启动端口"},
				{key: "debugSpring", label: "Debug Spring Profile", children: p.debugSpringProfile || "沿用普通启动配置"},
			] : []),
			{key: "work", label: "工作目录", children: p.workDir || p.root},
			{key: "build", label: "编译变量", children: variables(p.buildEnv, values?.buildEnv)},
			{key: "env", label: "启动变量", children: variables(p.runEnv, values?.runEnv)},
			...(values ? [
				{key: "vm", label: "JVM 参数", children: values.vmOptions.join(" ") || "无"},
				{key: "args", label: "程序参数", children: values.args.join(" ") || "无"},
			] : [{key: "args", label: "启动参数", children: <>JVM {p.vmOptions} 项 · 程序 {p.args} 项</>}]),
		]} />
		<Typography.Text type="secondary">编译和启动分别使用各自的环境变量。{!values ? "这里只显示变量名和参数数量。" : readOnly && "敏感值已隐藏。"}</Typography.Text>
		{error && <Alert type="error" title={error} />}
		{!!p.missing.length && <Alert type="warning" showIcon title={"缺少必填编译变量 " + p.missing.join("、")} />}
	</Flex>;
}

export default function ImportProfile({workspace: {roots, projects, grant}, initialRoot, onCancel, onImport}: {
	workspace: Workspace;
	initialRoot?: string;
	onCancel: () => void;
	onImport: (project: Project) => void;
}) {
	const [root, setRoot] = useState(initialRoot);
	const [profiles, setProfiles] = useState<Profile[]>([]);
	const [selected, setSelected] = useState<Profile>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [port, setPort] = useState<number | null>(null);
	const invalidPort = port != null && (!Number.isInteger(port) || port < 1 || port > 65535);

	useEffect(() => {
		if (!root) return;
		let cancelled = false;
		setPort(null);
		setBusy(true);
		setProfiles([]);
		setSelected(undefined);
		setError("");
		runner.preview(root).then(response => {
			if (cancelled) return;
			setBusy(false);
			if (!response.success) return setError(response.message);
			if (!response.result.length) return setError("未找到 IDEA Application 配置，请检查项目根目录。");
			setProfiles(response.result);
			setSelected(response.result[0]);
		});
		return () => {cancelled = true;};
	}, [root]);

	const [modal, context] = Modal.useModal();
	async function save() {
		if (!selected || !root || !roots.includes(root) || invalidPort) return;
		setBusy(true);
		const existing = projects.find(p => p.root === root && p.name === selected.name);
		if (existing && !await modal.confirm({
			title: "覆盖同名配置「" + selected.name + "」？",
			content: "此操作将用 IDEA 配置替换工具内的配置，包括环境变量和启动参数，并重置运行日志。",
			okText: "确认覆盖", okButtonProps: {danger: true}, cancelText: "取消",
		})) return setBusy(false);
		const response = await runner.import(root, selected.name, port ?? undefined, existing?.revision);
		setBusy(false);
		if (!response.success) return setError(response.message);
		onImport(response.result);
	}

	return <Modal title="导入 IDEA 配置" open width={640} onCancel={onCancel}
		okText="导入" cancelText="取消" onOk={save} okButtonProps={{disabled: !selected || !root || !roots.includes(root) || busy || invalidPort}}
		cancelButtonProps={{disabled: busy}} closable={!busy} keyboard={!busy} mask={{closable: false}}>
		{context}
		<Flex vertical gap={12} style={{marginTop: 16}}>
			<Alert showIcon type="warning" title="只导入可信项目。编译和启动会在本机执行项目代码。从 .idea 和 .run 只读导入，保存到 .super-toolbox。" />
			{roots.length ? <Select showSearch aria-label="项目根目录" value={root} placeholder="选择项目根目录"
				options={roots.map(value => ({value}))} onChange={setRoot} disabled={busy || !!initialRoot} loading={busy} /> :
				<Alert type="info" title={grant ? "暂无可用项目，请联系管理员。" : <>请前往<Link to="/server-settings#trusted-projects" onClick={onCancel}>服务端设置</Link>添加项目运行信任目录。</>} />}
			{!!profiles.length && <Select aria-label="运行配置" disabled={busy} value={selected?.name}
				options={profiles.map(p => ({value: p.name}))}
				onChange={name => {setPort(null); setSelected(profiles.find(p => p.name === name)); setError("");}} />}
			{error && <Alert type="error" showIcon title={error} />}
			{selected && <Flex align="center" gap={12} wrap>
				<label htmlFor="runner-port">Spring Boot 端口</label>
				<InputNumber id="runner-port" placeholder="沿用原配置" value={port} disabled={busy}
					style={{width: 150}} status={invalidPort ? "error" : undefined} onChange={setPort} />
				<Typography.Text type={invalidPort ? "danger" : "secondary"}>可选，填写 1 至 65535 的整数</Typography.Text>
			</Flex>}
			{selected && <EnvironmentCheck profile={selected} />}
			{selected && <ProfileDetails profile={selected} />}
		</Flex>
	</Modal>;
}
