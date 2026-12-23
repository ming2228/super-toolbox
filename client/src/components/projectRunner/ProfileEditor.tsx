import {useEffect, useState} from "react";
import {Alert, AutoComplete, Button, Flex, Form, Input, InputNumber, Modal, Select, Typography} from "antd";
import {Link} from "react-router-dom";
import {runner, type ConfigFields, type Discovery, type Project, type Workspace} from "../../http/projectRunner";
import {buildDraft, buildEnvironment, type BuildDraft, commandLineModes, environment, logEncodingFields, logEncodings, refreshBuildDraft, variables, type Variable} from "./profileFields";

function Environment({label, rows, update, fixed = false}: {
	label: string; rows: Variable[]; update: (rows: Variable[]) => void; fixed?: boolean;
}) {
	return <Flex vertical gap={6}>
		<Flex align="center" justify="space-between">
			<Typography.Text strong>{label}</Typography.Text>
			{!fixed && <Button onClick={() => update([...rows, {name: "", value: ""}])}>添加{label}</Button>}
		</Flex>
		{rows.map(({saved, name, value}, index) => {
			function change(patch: Partial<Variable>) {
				update(rows.map((row, i) => i === index ? {...row, ...patch} : row));
			}
			return <Flex key={index} gap={6}>
				<Input aria-label={label + "名"} placeholder="变量名" value={name} disabled={fixed || saved}
					onChange={e => change({name: e.target.value})} />
				<Input.TextArea autoSize={{minRows: 1, maxRows: 5}} autoComplete="off" spellCheck={false}
					aria-label={fixed ? label + " " + name : label + "值"} placeholder={value === null ? "保留已保存的值" : "变量值"} value={value ?? ""}
					onChange={e => change({value: e.target.value})} />
				{!fixed && <Button danger onClick={() => update(rows.filter((_, i) => i !== index))}>删除</Button>}
			</Flex>;
		})}
	</Flex>;
}

function ArgumentEditor({label, example, values, update}: {
	label: string; example: string; values: string[]; update: (values: string[]) => void;
}) {
	return <Flex vertical gap={6}>
		<Flex align="center" justify="space-between">
			<Typography.Text strong>{label}</Typography.Text>
			<Button onClick={() => update([...values, ""])}>添加{label}</Button>
		</Flex>
		<Typography.Text type="secondary">每行一个参数，例如 {example}。</Typography.Text>
		{values.map((value, index) => <Flex key={index} gap={6}>
			<Input.TextArea autoSize autoComplete="off" spellCheck={false} aria-label={label + (index + 1)}
				value={value} onChange={e => update(values.map((v, i) => index === i ? e.target.value : v))} />
			<Button danger onClick={() => update(values.filter((_, i) => index !== i))}>删除</Button>
		</Flex>)}
	</Flex>;
}

type EditorFields = ConfigFields & {port?: number; debugPort?: number; debugSpringProfile?: string};
const encodingOptions = Object.entries(logEncodings).map(([value, label]) => ({value, label}));
const required = [{required: true, whitespace: true, message: "请填写此项"}];
const grid = {display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(270px,100%),1fr))", columnGap: 16};

export default function ProfileEditor({workspace: {roots, grant}, initialRoot, project, copyAs, onCancel, onSave}: {
	workspace: Workspace; initialRoot?: string; project?: Project; copyAs?: string; onCancel: () => void; onSave: (project: Project) => void;
}) {
	const [form] = Form.useForm<EditorFields>();
	const [root, setRoot] = useState(project?.root ?? initialRoot ?? (roots.length === 1 ? roots[0] : undefined));
	const [discovery, setDiscovery] = useState<Discovery>();
	const [loading, setLoading] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [drafts, setDrafts] = useState(new Map<string, BuildDraft & {source: Discovery; module: string}>());
	const profile = Form.useWatch("profile", form)?.trim() ?? "";
	const module = Form.useWatch("module", form)?.trim() ?? "";
	const draft = drafts.get(profile);
	const build = draft?.module === module ? draft : undefined;
	const discovered = !!build;
	const selected = draft?.source ?? discovery;
	function updateBuild(group: keyof BuildDraft, rows: Variable[]) {
		setDrafts(current => new Map(current).set(profile, {...current.get(profile)!, [group]: rows}));
	}
	const [run, setRun] = useState<Variable[]>([]);
	const [vm, setVm] = useState<string[]>([]);
	const masked = !!grant && !!project;
	const [replaceArgs, setReplaceArgs] = useState(false);
	const [args, setArgs] = useState<string[]>([]);
	const [loaded, setLoaded] = useState(!project);
	const trusted = !!root && roots.includes(root);

	useEffect(() => {
		if (!root || !trusted) return;
		let cancelled = false;
		setLoading(true);
		setError("");
		setDiscovery(undefined);
		void Promise.all([runner.discover(root, project?.profile, project?.module), project && runner.editValues(project)]).then(([response, values]) => {
			if (cancelled) return;
			setLoading(false);
			if (values) {
				if (!values.success) return setError(values.message);
				setRun(variables(values.result.runEnv, project?.missingRun));
				setVm(values.result.vmOptions);
				setArgs(values.result.args);
				setLoaded(true);
			}
			if (!response.success) return setError(response.message);
			const data = response.result;
			setDiscovery(data);
			const initial = (project?.profile ?? data.profile).trim();
			const existing = values ? variables(values.result.buildEnv, project?.missingBuild) : [];
			setDrafts(new Map([[initial, {...buildDraft(data, existing), source: data, module: project?.module.trim() ?? ""}]]));
			if (project) return;
			const main = data.mains.length === 1 ? data.mains[0] : undefined;
			form.setFieldsValue({
				module: main?.module ?? (data.modules.length === 1 ? data.modules[0] : ""),
				mainClass: main?.mainClass ?? "", profile: data.profile,
			});
		}).catch(() => {
			if (cancelled) return;
			setLoading(false);
			setError("无法加载启动配置，请重新打开窗口。");
		});
		return () => {cancelled = true;};
	}, [form, root, project, trusted]);

	useEffect(() => {
		if (!root || !trusted || !discovery || loading) return;
		setError("");
		if (discovered) return;
		let cancelled = false;
		const timer = setTimeout(async () => {
			try {
				const response = await runner.discover(root, profile, module || undefined);
				if (cancelled) return;
				if (!response.success) return setError(response.message);
				setDrafts(current => new Map(current).set(profile, {
					...refreshBuildDraft(response.result, current.get(profile)), source: response.result, module,
				}));
			} catch {
				if (!cancelled) setError("无法识别编译变量，请重新选择模块或 Maven Profile。");
			}
		}, 300);
		return () => {cancelled = true; clearTimeout(timer);};
	}, [root, trusted, discovery, loading, profile, module, discovered]);

	async function save({port, debugPort, debugSpringProfile, ...fields}: EditorFields) {
		if (!loaded || !trusted || !root || busy || loading || !build || module !== fields.module.trim() || profile !== (fields.profile?.trim() ?? "")) return;
		setError("");
		setBusy(true);
		try {
			for (const [rows, missing] of [[build.custom, project?.missingBuild], [run, project?.missingRun]] as const) {
				if (rows.some(row => missing?.includes(row.name) && !row.value)) throw new Error("请补齐本机缺失的变量值，或删除不需要的变量。");
			}
			const result = await runner.saveConfig({
				root, id: copyAs ? undefined : project?.id, copyFrom: copyAs ? project?.id : undefined, revision: project?.revision, port: port ?? undefined,
				debugPort: debugPort ?? undefined, debugSpringProfile: debugSpringProfile?.trim() ?? "",
				config: {
					...fields, name: fields.name.trim(), module: fields.module.trim(), mainClass: fields.mainClass.trim(),
					jdk: fields.jdk?.trim() ?? "", settings: fields.settings?.trim() ?? "", profile: fields.profile?.trim() ?? "",
					workDir: fields.workDir?.trim() ?? "", springProfile: fields.springProfile?.trim() ?? "",
					buildEnv: buildEnvironment(build), runEnv: environment(run, "启动变量"),
					...(masked && !replaceArgs ? {} : {vmOptions: vm, args}),
				},
			});
			if (result.success) onSave(result.result);
			else setError(result.message);
		} catch (e) {
			setError(e instanceof Error ? e.message : "保存配置失败");
		} finally {
			setBusy(false);
		}
	}

	const mains = selected?.mains.filter(item => !module || item.module === module) ?? [];
	return <Modal open width={740} title={copyAs ? "复制启动配置" : project ? "编辑启动配置" : "新建启动配置"}
		onCancel={onCancel} onOk={form.submit} okText={copyAs ? "保存副本" : "保存配置"} cancelText="取消" confirmLoading={busy}
		okButtonProps={{disabled: loading || !trusted || !loaded || !build}} cancelButtonProps={{disabled: busy}}
		closable={!busy} keyboard={!busy} mask={{closable: false}} style={{top: "5vh"}}>
		<Typography.Paragraph type="secondary">共享配置写入 .super-toolbox，端口仅本机生效。环境变量值在本机加密保存，不回写 IDEA。{copyAs ? "副本保留原参数和环境变量，保存前请检查名称和端口。原配置不变。" : project ? "保存后保留日志，运行中的实例重启后使用新配置。仅修改端口、启动变量或启动参数时可复用编译缓存。" : "编译和启动会在本机执行项目代码。"}</Typography.Paragraph>
		{!roots.length ? <Alert type="info" title={grant ? "暂无可用项目，请联系管理员。" : <>请前往<Link to="/server-settings#trusted-projects" onClick={onCancel}>服务端设置</Link>添加项目运行信任目录。</>} /> :
			<Form.Item label="项目根目录" style={{marginBottom: 12}}>
				<Select showSearch aria-label="项目根目录" value={root} placeholder="选择已授权的项目" loading={loading}
					disabled={busy || !!project || !!initialRoot} options={roots.map(value => ({value}))}
					onChange={value => {
						if (value === root) return;
						form.resetFields();
						setDrafts(new Map()); setDiscovery(undefined); setRun([]); setArgs([]); setVm([]);
						setRoot(value);
					}} />
			</Form.Item>}
		{root && !trusted && <Alert type="warning" title="项目授权已撤销，请关闭窗口并检查信任目录。" />}
		<Form form={form} initialValues={{...project, ...logEncodingFields(project), name: copyAs ?? project?.name, shortenCommandLine: project?.shortenCommandLine ?? "auto"}} layout="vertical" autoComplete="off" onFinish={save}
			disabled={busy || !trusted || loading || !loaded} scrollToFirstError style={{maxHeight: "58vh", overflowY: "auto", paddingInline: 4}}>
			<div style={grid}>
				<Form.Item label="配置名称" name="name" rules={required}><Input /></Form.Item>
				<Form.Item label="模块" name="module" rules={required}>
					<AutoComplete placeholder="模块相对路径，根模块填 ." options={selected?.modules.map(value => ({value}))}
						showSearch={{filterOption: true}} />
				</Form.Item>
			</div>
			<Form.Item label="启动类" name="mainClass" rules={required}>
				<AutoComplete placeholder="选择或输入完整类名，如 com.example.Application" showSearch={{filterOption: true}}
					options={mains.map(({module, mainClass}) => ({value: mainClass, label: mainClass + " · " + module, module}))}
					onSelect={(_, option) => form.setFieldValue("module", option.module)} />
			</Form.Item>
			<div style={grid}>
				<Form.Item label="Spring Boot 端口" name="port" rules={[{type: "integer", min: 1, max: 65535, message: "请输入 1 至 65535 的整数"}]}>
					<InputNumber placeholder="沿用启动参数" style={{width: "100%"}} />
				</Form.Item>
				<Form.Item label="Spring Profile" name="springProfile"><Input placeholder="沿用启动参数" /></Form.Item>
				<Form.Item label="Debug 启动端口" name="debugPort" tooltip="Debug 模式的 Spring Boot 业务端口。调试器连接端口由工具自动分配。"
					rules={[{type: "integer", min: 1, max: 65535, message: "请输入 1 至 65535 的整数"}]}>
					<InputNumber placeholder="沿用普通启动端口" style={{width: "100%"}} />
				</Form.Item>
				<Form.Item label="Debug Spring Profile" name="debugSpringProfile"><Input placeholder="沿用普通启动配置" /></Form.Item>
				<Form.Item label="JDK 版本" name="jdk"><AutoComplete placeholder="留空自动匹配" options={["8","11","17","21","25"].map(value => ({value}))} /></Form.Item>
				<Form.Item label="Maven Profile" name="profile">
					<AutoComplete allowClear placeholder="默认" options={discovery?.profiles?.map(value => ({value}))} />
				</Form.Item>
				<Form.Item label="Maven settings" name="settings"><Input placeholder="默认，或指定 settings.xml 路径" /></Form.Item>
				<Form.Item label="工作目录" name="workDir"><Input placeholder="默认使用项目根目录" /></Form.Item>
				<Form.Item label="编译日志编码" name="buildLogEncoding"><Select options={encodingOptions} /></Form.Item>
				<Form.Item label="运行日志编码" name="runLogEncoding"><Select options={encodingOptions} /></Form.Item>
			</div>
			{project && profile !== project.profile.trim() && project.buildEnv.length > 0 &&
				<Alert style={{marginBottom: 12}} type="warning" showIcon title="已切换 Maven Profile。为避免混用密钥，原编译变量未带入。保存后将替换原编译变量，切回原 Profile 可恢复草稿。" />}
			<Form.Item label="缩短命令行" name="shortenCommandLine"
				extra="普通启动和 Debug 启动共用。自动模式下，JDK 9 及以上使用 @argfile，JDK 8 及以下或版本未知时使用 JAR manifest。">
				<Select options={Object.entries(commandLineModes).map(([value, label]) => ({value, label}))} />
			</Form.Item>
			<Flex vertical gap={12}>
				<Typography.Text type="secondary">{masked ? "已保存的变量和参数不回显，未修改时保留原值。" : "变量值在此处明文显示。"}启动参数会写入共享文件，请将密钥放在环境变量中。</Typography.Text>
				{discovery && !build && !error && <Typography.Text type="secondary">正在识别编译变量…</Typography.Text>}
				{build && <>
					<Typography.Text type="secondary">按模块和 Maven Profile 识别。仅 Maven 强制检查项必填。普通引用可能需要填写，有默认值、仅用于激活或插件已跳过的变量可选。两类留空均不传入。</Typography.Text>
					{!!build.required.length && <Environment fixed label="必填编译变量" rows={build.required} update={rows => updateBuild("required", rows)} />}
					{!!build.suggested.length && <Environment fixed label="可能需要的编译变量" rows={build.suggested} update={rows => updateBuild("suggested", rows)} />}
					{!!build.optional.length && <Environment fixed label="可选编译变量" rows={build.optional} update={rows => updateBuild("optional", rows)} />}
					<Environment label="自定义编译变量" rows={build.custom} update={rows => updateBuild("custom", rows)} />
				</>}
				<Environment label="启动变量" rows={run} update={setRun} />
				{masked && !replaceArgs ? <Button onClick={() => setReplaceArgs(true)}>替换全部 JVM 参数和程序参数</Button> : <>
				<ArgumentEditor label="JVM 参数" example="-Xmx1g 或 -Dfile.encoding=UTF-8" values={vm} update={setVm} />
				<ArgumentEditor label="程序参数" example="--logging.level.root=INFO" values={args} update={setArgs} /></>}
			</Flex>
		</Form>
		{error && <Alert type="error" showIcon title={error} />}
	</Modal>;
}
