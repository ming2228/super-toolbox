import {useState} from "react";
import {Alert, Flex, Form, Input, Modal, Tabs, Typography} from "antd";
import {apiUrl} from "../../http/apiBase.ts";
import http from "../../http/defaultInstance.ts";
import {GitAccounts} from "./GitAccounts.tsx";
import {SshHost, SshKeys, type Manage} from "./GitAuth.tsx";

const {Text} = Typography;
const timeout = 150_000;
const sshAddress = (url: string) => /^ssh:\/\/|^[\w.-]+@[\w.-]+:/.test(url);

export default function GitCredentialsSettings({close}: {close: () => void}) {
	const [tab, setTab] = useState("accounts");
	const [target, setTarget] = useState("");
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState("");
	const clear = () => {setError(""); setNotice("");};
	const manage: Manage = async <T,>(action: string, input: object, success: string) => {
		if (busy) return;
		setBusy(action); clear();
		try {
			const res = await http.post<T>(apiUrl("/git/ssh"), {action, url: target.trim(), ...input}, {timeout});
			if (!res.success) {setError(res.message || "操作失败"); return;}
			setNotice(success);
			return res.result;
		} finally {setBusy("");}
	};
	return <Modal open title="Git 凭证管理" width={970} footer={null} closable={!busy} keyboard={!busy} mask={{closable: !busy}} onCancel={close}>
		<Flex vertical gap={8}>
			{error && <Alert showIcon type="error" title={error}/>}
			{notice && <Alert showIcon type="success" title={notice}/>}
			<Tabs destroyOnHidden activeKey={tab} onChange={key => {clear(); setTab(key);}} items={[
				{key: "accounts", label: "HTTP / HTTPS 账号", disabled: !!busy, children: <GitAccounts busy={busy} setBusy={setBusy}/>},
				{key: "keys", label: "SSH 密钥", disabled: !!busy, children: <Form layout="vertical" disabled={!!busy} component="div" style={{maxWidth: 740}}>
					<SshKeys busy={busy} manage={manage}/>
				</Form>},
				{key: "host", label: "SSH 主机", disabled: !!busy, children: <Flex vertical gap={10} style={{maxWidth: 740}}>
					<Text type="secondary">首次使用 SSH 连接前，请先核对服务器主机指纹。</Text>
					<Input disabled={!!busy} value={target} aria-label="SSH 地址" onChange={e => {setTarget(e.target.value); clear();}} placeholder="git@host:team/repo.git"/>
					{sshAddress(target.trim()) && <SshHost key={target.trim()} busy={busy} manage={manage}/>}
				</Flex>}
			]}/>
		</Flex>
	</Modal>;
}
