import {useEffect, useState} from "react";
import {Alert, Button, Card, Checkbox, Flex, Input, Modal, Popconfirm, Radio, Tag, Typography} from "antd";
import {FolderOpenOutlined, PlusOutlined, ReloadOutlined} from "@ant-design/icons";
import {runner, type Directory, type DirectorySettings} from "../../http/projectRunner";
import DirectoryPicker from "./DirectoryPicker";

const revokeNotice = "撤销授权会隐藏对应的运行配置，保留配置快照和项目文件。请先停止相关任务。";

export function DirectoryEditor({settings, original, onSave, onCancel, addingProject}: {
	addingProject?: boolean;
	settings: DirectorySettings;
	original?: Directory;
	onSave: (settings: DirectorySettings) => void;
	onCancel: () => void;
}) {
	const [browsing, setBrowsing] = useState(false);
	const [path, setPath] = useState(original?.path ?? "");
	const [recursive, setRecursive] = useState(original?.recursive ?? false);
	const [projects, setProjects] = useState(original?.recursive ? original.projects : []);
	const [options, setOptions] = useState<string[] | undefined>(original?.recursive ? original.projects : undefined);
	const [busy, setBusy] = useState<"scan" | "pick" | "save">();
	const [error, setError] = useState("");
	const root = path.trim();

	function changePath(value: string) {
		setPath(value);
		if (value.trim() === root) return;
		setProjects([]);
		setOptions(undefined);
		setError("");
	}

	async function pick() {
		setBusy("pick");
		const response = await runner.pick();
		setBusy(undefined);
		if (!response.success) return setError(response.message);
		if (response.result) changePath(response.result);
	}

	async function scan() {
		setBusy("scan");
		setError("");
		const response = await runner.scan(root);
		setBusy(undefined);
		if (!response.success) return setError(response.message);
		const found = new Set(response.result);
		setOptions(response.result);
		setProjects(previous => previous.filter(project => found.has(project)));
	}

	async function save() {
		setBusy("save");
		setError("");
		const response = await runner.saveDirectory({
			revision: settings.revision, original: original?.path, root, recursive, projects: recursive ? projects : [],
		});
		setBusy(undefined);
		if (!response.success) return setError(response.message);
		onSave(response.result);
	}

	const granted = new Set(settings.directories.filter(item => item.path !== original?.path).flatMap(item => item.projects));
	const removed = original?.projects.filter(project => recursive ? !projects.includes(project) : project !== root);
	return <Modal open title={addingProject ? "添加项目" : original ? "编辑信任目录" : "添加信任目录"} width={660}
		onCancel={onCancel} onOk={save} okText="保存" cancelText="取消" confirmLoading={busy === "save"}
		okButtonProps={{disabled: !!busy || !root || (recursive && !projects.length)}}
		cancelButtonProps={{disabled: !!busy}} closable={!busy} keyboard={!busy} mask={{closable: false}}>
		<Flex vertical gap={12} style={{marginTop: 16}}>
			{addingProject && <Alert showIcon type="warning" title="只添加可信项目" description="保存会将所选项目加入服务端信任目录，并读取已有运行配置。编译和启动会在本机执行项目代码。" />}
			<Radio.Group value={recursive} disabled={!!busy} onChange={event => {
				setRecursive(event.target.value);
				setError("");
			}} options={[{label: "单个项目", value: false}, {label: "项目集合", value: true}]} />
			<Flex gap={8} wrap>
				<Input style={{flex: "1 1 220px"}} aria-label="目录路径" placeholder="输入本机绝对路径，支持 ~/" disabled={!!busy}
					value={path} onChange={event => changePath(event.target.value)} />
				<Button icon={<FolderOpenOutlined />} disabled={!!busy} onClick={() => setBrowsing(true)}>选择目录</Button>
				{settings.desktop && <Button icon={<FolderOpenOutlined />} loading={busy === "pick"} disabled={!!busy}
					onClick={pick}>系统选择</Button>}
			</Flex>
			{browsing && <DirectoryPicker onCancel={() => setBrowsing(false)} onConfirm={value => {
				changePath(value);
				setBrowsing(false);
			}} />}
			{recursive ? <>
				<Typography.Text type="secondary">递归扫描后，仅授权勾选的项目。新增项目需重新扫描并勾选。</Typography.Text>
				<Flex align="center" gap={12}>
					<Button disabled={!!busy || !root} loading={busy === "scan"} onClick={scan}>
						{options ? "重新扫描" : "扫描项目"}
					</Button>
					{options && <Typography.Text>已选 {projects.length} / {options.length}</Typography.Text>}
				</Flex>
				{options && (options.length ? <Checkbox.Group disabled={!!busy} value={projects}
					options={options.map(value => granted.has(value)
						? {value, label: value + "（已在其他目录授权）", disabled: true}
						: {value, label: value})}
					onChange={setProjects} style={{display: "flex", flexDirection: "column", flexWrap: "nowrap",
						maxHeight: "36vh", overflowY: "auto", overflowWrap: "anywhere", gap: 8}} /> :
					<Alert type="info" title="未发现可授权的项目，请检查集合目录。" />)}
			</> : <Typography.Text type="secondary">填写项目根目录。保存后仅授权该项目。</Typography.Text>}
			{!!removed?.length && <Alert type="warning" title={`将撤销 ${removed.length} 个项目的授权`} description={revokeNotice} />}
			{error && <Alert type="error" showIcon title={error} />}
		</Flex>
	</Modal>;
}

export default function TrustedDirectories() {
	const [settings, setSettings] = useState<DirectorySettings>();
	const [editor, setEditor] = useState<{original?: Directory}>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [reload, setReload] = useState(0);

	useEffect(() => {
		let cancelled = false;
		setBusy(true);
		setError("");
		void runner.directories().then(response => {
			if (cancelled) return;
			setBusy(false);
			if (response.success) setSettings(response.result);
			else setError(response.message);
		});
		return () => {cancelled = true;};
	}, [reload]);

	async function remove(path: string) {
		if (!settings) return;
		setBusy(true);
		setError("");
		const response = await runner.deleteDirectory(settings.revision, path);
		setBusy(false);
		if (response.success) setSettings(response.result);
		else setError(response.message);
	}

	return <Card title="项目运行信任目录">
		<Flex vertical gap={12}>
			<Typography.Text type="secondary">授权后打开项目运行会在项目根目录生成 .super-toolbox 配置。编译和启动会执行项目代码，请只授权可信项目。</Typography.Text>
			<Flex gap={8}>
				<Button type="primary" icon={<PlusOutlined />} disabled={!settings || busy} onClick={() => setEditor({})}>添加目录</Button>
				<Button icon={<ReloadOutlined />} loading={busy} onClick={() => setReload(value => value + 1)}>刷新</Button>
			</Flex>
			{error && <Alert type="error" showIcon title={error} />}
			{settings?.directories.length === 0 && <Typography.Text type="secondary">尚未添加信任目录</Typography.Text>}
			{settings?.directories.map(directory => <Flex key={directory.path} align="center" gap={8} wrap>
				<Tag>{directory.recursive ? `项目集合 · ${directory.projects.length}` : "单个项目"}</Tag>
				<Typography.Text style={{flex: "1 1 200px", overflowWrap: "anywhere"}}>{directory.path}</Typography.Text>
				<Button disabled={busy} onClick={() => setEditor({original: directory})}>编辑</Button>
				<Popconfirm title="删除信任目录？" description={revokeNotice} okText="删除" cancelText="取消"
					onConfirm={() => remove(directory.path)}>
					<Button disabled={busy} danger>删除</Button>
				</Popconfirm>
			</Flex>)}
			{settings && editor && <DirectoryEditor settings={settings} original={editor.original}
				onCancel={() => setEditor(undefined)} onSave={next => {
					setSettings(next);
					setEditor(undefined);
					setError("");
				}} />}
		</Flex>
	</Card>;
}
