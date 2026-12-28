import {useEffect, useState} from "react";
import {Alert, App, Button, Card, ConfigProvider, Flex, Modal, Radio, Spin, Typography} from "antd";
import {envApi, type StorageState} from "../../http/runnerEnvironment";
import {DirectoryInput, toolNames} from "./EnvironmentDialog";
import {bytes, JobStatus} from "./EnvironmentManager";

const {Text} = Typography;
const names = {...toolNames, git: "Git", ai: "AI"};
const folders = {jdk: ".jdks", maven: ".mavens", git: ".gits", ai: ".ai"};
const kinds = ["jdk", "maven", "git", "ai"] as const;

export function storageParent(root: string) {
	// Keep the separator of a disk root, including C:\ on Windows.
	return root.replace(/[\\/]\.super-toolbox(?:-debug)?[\\/]*$/, (suffix, index) =>
		index === 0 || /^[A-Za-z]:$/.test(root.slice(0, index)) ? suffix[0] : "");
}

export function storagePaths(root: string, ai?: string) {
	const separator = root.startsWith("/") ? "/" : "\\";
	return kinds.map(kind => ({kind, path: kind === "ai" && ai ? ai : root + separator + folders[kind]}));
}

function StoragePaths({root, ai}: {root: string; ai?: string}) {
	return <Flex vertical gap={6}>
		{storagePaths(root, ai).map(({kind, path}) => <Flex key={kind} gap={8}>
			<Text strong style={{minWidth: 60}}>{names[kind]}</Text>
			<Text copyable>{path}</Text>
		</Flex>)}
	</Flex>;
}

function StorageDialog({state, migrateOnly, onChange, onClose}: {
	state: StorageState;
	migrateOnly: boolean;
	onChange: (next: StorageState) => void;
	onClose: () => void;
}) {
	const defaultPath = storageParent(state.defaultRoot);
	const [value, setValue] = useState(storageParent(state.root));
	const [preview, setPreview] = useState<StorageState>();
	const [error, setError] = useState("");
	const [retry, setRetry] = useState(0);
	const [confirm, setConfirm] = useState(migrateOnly);
	const [migrate, setMigrate] = useState(true);
	const [busy, setBusy] = useState(false);
	const path = value.trim();
	const requestPath = path === defaultPath ? "" : path;

	useEffect(() => {
		if (!path) return;
		let stale = false;
		const timer = window.setTimeout(async () => {
			const response = await envApi.previewStorage(requestPath);
			if (stale) return;
			if (response.success) setPreview(response.result);
			else setError(response.message || "无法预览下载目录");
		}, 300);
		return () => {stale = true; window.clearTimeout(timer);};
	}, [path, requestPath, retry]);

	function changePath(next: string) {
		if (next.trim() !== path) {
			setPreview(undefined);
			setError("");
		}
		setValue(next);
	}

	const items = preview?.items ?? [];
	const sameRoot = preview?.root === preview?.target;
	const retainedAi = confirm && !sameRoot && !migrate ? items.find(item => item.kind === "ai")?.directory : undefined;
	const blocked = items.some(item => item.issue);
	const running = preview?.job?.status === "running";
	const canSave = preview && !running && (!sameRoot || items.length > 0) && (!migrateOnly || sameRoot) && !(confirm && blocked && (sameRoot || migrate));
	async function save() {
		if (!preview || !canSave || busy) return;
		if (items.length && !confirm) {
			setMigrate(true);
			setConfirm(true);
			return;
		}
		setBusy(true);
		const response = await envApi.saveStorage(requestPath, !!items.length && (sameRoot || migrate), preview.revision);
		setBusy(false);
		if (response.success) {
			onChange(response.result);
			onClose();
		} else {
			setPreview(undefined);
			setError(response.message || "无法保存下载目录");
		}
	}

	return <Modal open title={confirm ? "确认迁移已有下载" : "设置扩展依赖下载目录"} width={660}
		okText={confirm ? sameRoot || migrate ? "确认迁移" : "仅修改目录" : items.length ? "下一步" : "保存目录"}
		onOk={save} okButtonProps={{disabled: !canSave}} confirmLoading={busy}
		cancelText="取消" onCancel={onClose} cancelButtonProps={{disabled: busy}} keyboard={!busy} closable={!busy} mask={{closable: false}}>
		<ConfigProvider componentDisabled={busy}>
			<Flex vertical gap={12} style={{marginTop: 16, overflowWrap: "anywhere"}}>
				{!confirm && <>
					<Flex justify="space-between" align="center">
						<Text strong>服务端父目录</Text>
						<Button size="small" type="link" disabled={path === defaultPath} onClick={() => changePath(defaultPath)}>恢复默认</Button>
					</Flex>
					<DirectoryInput canBrowse label="扩展依赖下载父目录" value={value} onChange={changePath}/>
					<Text type="secondary">自动在所选目录下创建 {state.defaultRoot.split(/[\\/]/).pop()}。默认位置为 {state.defaultRoot}</Text>
				</>}
				{error && <Alert showIcon type="error" title={error} action={<Button size="small" onClick={() => {
					setError("");
					setConfirm(migrateOnly);
					setRetry(n => n + 1);
				}}>重新预览</Button>}/>}
				{path && !error && !preview && <Spin/>}
				{preview && <>
					{confirm && <Text>当前目录　{preview.root}</Text>}
					<Text strong>实际下载位置</Text>
					<StoragePaths root={preview.target} ai={retainedAi}/>
					{running && <Alert type="info" title="已有迁移任务正在执行，请稍后再试。"/>}
					{migrateOnly && (!sameRoot || !items.length) && <Alert type="info" title="目录或待迁移列表已变化，请关闭并刷新。"/>}
					{confirm && !!items.length && <>
						<Text strong>已有 {items.length} 项下载，{blocked ? "可读取部分" : "共"} {bytes(items.reduce((sum, item) => sum + item.bytes, 0))}</Text>
						{blocked && <Alert showIcon type="error" title="部分安装无法迁移" description={sameRoot ? "请检查下列目录后重新预览。" : "可先仅修改后续下载目录，检查下列目录后再迁移。"}/>}
						<div style={{maxHeight: "24vh", overflow: "auto"}}>
							{items.map(item => <Flex gap={8} key={item.kind + item.directory}>
								<Text style={{minWidth: 60}}>{names[item.kind]}</Text>
								<Text style={{flex: 1}}>{item.directory}</Text>
								{item.issue ? <Text type="danger">{item.issue}</Text> : <Text type="secondary">{bytes(item.bytes)}</Text>}
							</Flex>)}
						</div>
						{!sameRoot && <Radio.Group value={migrate} onChange={event => setMigrate(event.target.value)}>
							<Flex vertical gap={6}>
								<Radio value={true}>迁移已有下载（推荐）</Radio>
								<Radio value={false}>仅修改后续下载目录，已有安装保留在原位置</Radio>
							</Flex>
						</Radio.Group>}
						{retainedAi &&
							<Alert type="info" title="AI 模型和运行时共用一个目录。迁移前，AI 的使用和下载都将继续在原目录进行。"/>}
						{(sameRoot || migrate) && <Alert showIcon type="warning" title="请先停止占用依赖的程序、停止 AI 下载并卸载已加载的模型"
							description="迁移后，引用旧路径的外部脚本和环境变量需要手动更新。手动添加的工具不会移动。"/>}
					</>}
				</>}
			</Flex>
		</ConfigProvider>
	</Modal>;
}

export default function EnvironmentSettings() {
	const {message} = App.useApp();
	const [state, setState] = useState<StorageState>();
	const [error, setError] = useState("");
	const [editing, setEditing] = useState<"settings" | "migrate">();
	const [busy, setBusy] = useState(false);
	const [retry, setRetry] = useState(0);
	const job = state?.job;
	const running = job?.status === "running";

	useEffect(() => {
		if (busy || editing) return;
		let stale = false;
		let polling = running;
		async function refresh() {
			const response = await envApi.storage();
			if (stale) return;
			if (response.success) {
				polling = response.result.job?.status === "running";
				setState(response.result);
				setError("");
			} else setError(response.message || "无法读取下载目录");
			if (polling) timer = window.setTimeout(refresh, response.success ? 1000 : 5000);
		}
		let timer = window.setTimeout(refresh, 0);
		return () => {stale = true; window.clearTimeout(timer);};
	}, [busy, editing, retry]);

	async function cancel(id: string) {
		setBusy(true);
		const response = await envApi.cancelStorage(id);
		setBusy(false);
		if (response.success) setState(response.result);
		else message.error(response.message || "取消迁移失败");
	}

	return <Card title="扩展依赖下载目录" extra={<Button disabled={!state || running}
		onClick={() => setEditing("settings")}>设置目录</Button>}>
		<Flex vertical gap={10} style={{overflowWrap: "anywhere"}}>
			{error && <Alert showIcon type="error" title={error}
				action={<Button size="small" onClick={() => setRetry(value => value + 1)}>重试</Button>} />}
			{!state && !error && <Spin />}
			{state && <>
				<StoragePaths root={state.root} ai={state.items.find(item => item.kind === "ai")?.directory}/>
				<Text type="secondary">在「项目运行」中管理 JDK 和 Maven，在「Git」中管理 Git。AI 目录保存模型和运行时。</Text>
				{running && <Text>正在迁移到　{state.target}</Text>}
				{job && <JobStatus key={job.id} job={job} busy={busy} onCancel={() => cancel(job.id)}/>}
				{!running && !!state.items.length && <Alert type="info" showIcon title={`有 ${state.items.length} 项下载位于其他目录`}
					action={<Button size="small" onClick={() => setEditing("migrate")}>迁移已有下载</Button>}/>}
				{editing && <StorageDialog state={state} migrateOnly={editing === "migrate"}
					onClose={() => setEditing(undefined)} onChange={next => {
						setState(next);
						if (!next.job) message.success("已更新扩展依赖下载目录");
					}}/>}
			</>}
		</Flex>
	</Card>;
}
