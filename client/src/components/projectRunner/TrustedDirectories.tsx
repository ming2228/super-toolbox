import {useEffect, useState} from "react";
import {Alert, Button, Checkbox, Flex, Input, Modal, Popconfirm, Tag, Typography} from "antd";
import {FolderOpenOutlined, PlusOutlined, ReloadOutlined} from "@ant-design/icons";
import {runner, type Directory, type DirectorySettings} from "../../http/projectRunner";
import {pickServerDirectory} from "../../utils/serverPathPicker";
import DirectoryPicker from "./DirectoryPicker";

const revokeNotice = "请先停止相关任务。失去授权的项目将从各账号的项目栏隐藏，项目文件和配置快照会保留。";

export default function TrustedDirectories({onCancel, onChange}: {onCancel: () => void; onChange: () => void}) {
	const [settings, setSettings] = useState<DirectorySettings>();
	const [draft, setDraft] = useState<Directory & {original?: Directory}>();
	const [browsing, setBrowsing] = useState(false);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState<"load" | "pick" | "save" | "delete" | undefined>("load");
	const [reload, setReload] = useState(0);
	const adding = !!draft && !draft.original;
	const root = draft?.path.trim() ?? "";

	useEffect(() => {
		let cancelled = false;
		setBusy("load");
		setError("");
		void runner.directories().then(response => {
			if (cancelled) return;
			setBusy(undefined);
			if (response.success) setSettings(response.result);
			else setError(response.message);
		});
		return () => {cancelled = true;};
	}, [reload]);

	function edit(next?: Directory & {original?: Directory}) {
		setError("");
		setDraft(next);
	}

	function selectPath(path: string) {
		setDraft(current => current && {...current, path});
		setBrowsing(false);
	}

	async function pick() {
		setBusy("pick");
		try {
			await pickServerDirectory(selectPath, () => setBrowsing(true));
		} finally {
			setBusy(undefined);
		}
	}

	async function save() {
		if (!settings || !draft || !root || busy) return;
		setBusy("save");
		setError("");
		const response = await runner.saveDirectory({
			revision: settings.revision, original: draft.original?.path, root, trustSubdirectories: draft.trustSubdirectories,
		});
		setBusy(undefined);
		if (!response.success) return setError(response.message);
		setSettings(response.result);
		setDraft(undefined);
		onChange();
	}

	async function remove(path: string) {
		if (!settings || draft || busy) return;
		setBusy("delete");
		setError("");
		const response = await runner.deleteDirectory(settings.revision, path);
		setBusy(undefined);
		if (response.success) {
			setSettings(response.result);
			onChange();
		} else setError(response.message);
	}

	const editor = draft && <Flex key={draft.original?.path} vertical gap={8}>
		<Flex gap={8} align="center" wrap>
			<Input style={{flex: "1 1 220px"}} aria-label="目录路径" placeholder="输入服务端绝对路径，支持 ~/" disabled={!!busy}
				value={draft.path} onChange={event => selectPath(event.target.value)} />
			<Button icon={<FolderOpenOutlined />} loading={busy === "pick"} disabled={!!busy} onClick={pick}>选择目录</Button>
			<Checkbox disabled={!!busy} checked={draft.trustSubdirectories}
				onChange={event => setDraft({...draft, trustSubdirectories: event.target.checked})}>信任子目录</Checkbox>
			<Button disabled={!!busy} onClick={() => edit()}>取消</Button>
			<Button type="primary" disabled={!!busy || !root} loading={busy === "save"} onClick={save}>保存</Button>
		</Flex>
		{draft.original && (draft.original.path !== root || (draft.original.trustSubdirectories && !draft.trustSubdirectories)) &&
			<Alert type="warning" title={revokeNotice} />}
		{error && <Alert type="error" showIcon title={error} />}
	</Flex>;

	return <Modal open title="管理信任目录" width={800} footer={null} onCancel={onCancel}
		closable={!busy} keyboard={!busy && !draft} mask={{closable: false}}>
		<Flex vertical gap={12}>
			<Typography.Text type="secondary">信任目录对所有获授权账号生效。添加目录后，可通过「扫描项目」将项目添加到自己的项目栏。</Typography.Text>
			{draft && <Alert showIcon type="warning" title="仅添加可信目录" description="勾选「信任子目录」后，扫描范围将包含各级子目录。编译和启动会在服务器上执行项目代码。" />}
			<Flex gap={8}>
				<Button type="primary" icon={<PlusOutlined />} disabled={!settings || !!busy || !!draft}
					onClick={() => edit({path: "", trustSubdirectories: false})}>添加目录</Button>
				<Button icon={<ReloadOutlined />} loading={busy === "load"} disabled={!!draft || !!busy}
					onClick={() => setReload(value => value + 1)}>刷新</Button>
			</Flex>
			{!draft && error && <Alert type="error" showIcon title={error} />}
			{adding && editor}
			{!adding && settings?.directories.length === 0 && <Typography.Text type="secondary">尚未添加信任目录</Typography.Text>}
			{settings?.directories.map(directory => draft?.original?.path === directory.path ? editor :
				<Flex key={directory.path} align="center" gap={8}>
					<Typography.Text ellipsis title={directory.path} style={{minWidth: 0, flex: "0 1 auto"}}>{directory.path}</Typography.Text>
					{directory.trustSubdirectories && <Tag color="blue" style={{flex: "none"}}>信任子目录</Tag>}
					<Button style={{marginInlineStart: "auto", flex: "none"}} disabled={!!busy || !!draft} onClick={() => edit({...directory, original: directory})}>编辑</Button>
					<Popconfirm title="删除信任目录？" description={revokeNotice} okText="删除" cancelText="取消"
						onConfirm={() => remove(directory.path)}>
						<Button style={{flex: "none"}} disabled={!!busy || !!draft} danger>删除</Button>
					</Popconfirm>
				</Flex>)}
			{browsing && <DirectoryPicker onCancel={() => setBrowsing(false)} onConfirm={selectPath} />}
		</Flex>
	</Modal>;
}
