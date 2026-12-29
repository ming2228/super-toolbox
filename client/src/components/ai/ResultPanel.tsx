import {App, Button, Flex, Input, Typography} from "antd";
import {CopyOutlined, DownloadOutlined, TranslationOutlined} from "@ant-design/icons";
import {copyToClipboard} from "../../utils/utils.ts";
import {saveDownload} from "../../utils/saveDownload.ts";

export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

type Props = {
	title: string;
	text: string;
	detail?: string;
	error?: string;
	placeholder: string;
	filename: string;
	onTranslate?: () => void;
};

export function ResultPanel({title, text, detail, error, placeholder, filename, onTranslate}: Props) {
	const {message} = App.useApp();
	return <div className="ai-panel">
		<Flex align="center" justify="space-between" wrap gap={6}>
			<Typography.Text strong>{title}</Typography.Text>
			<Flex gap={6} wrap>
				{onTranslate && <Button icon={<TranslationOutlined />} disabled={!text} onClick={onTranslate}>转到翻译</Button>}
				<Button icon={<CopyOutlined />} disabled={!text} onClick={() => {
					void copyToClipboard(text).then(() => message.success("已复制")).catch(e => message.error(errorText(e)));
				}}>复制</Button>
				<Button icon={<DownloadOutlined />} disabled={!text} onClick={() => {
					void saveDownload(new Blob([text], {type: "text/plain;charset=utf-8"}), filename)
						.catch(e => message.error(errorText(e)));
				}}>导出 {filename.split(".").pop()?.toUpperCase()}</Button>
			</Flex>
		</Flex>
		{error && <Typography.Text role="alert" type="danger">{error}</Typography.Text>}
		<Input.TextArea aria-label={title} readOnly value={text} placeholder={placeholder} />
		<Typography.Text type="secondary">{detail || "\u00a0"}</Typography.Text>
	</div>;
}
