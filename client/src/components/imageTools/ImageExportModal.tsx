import {useState} from "react";
import {Alert, Checkbox, ColorPicker, Flex, Input, Modal, Select, Slider, Typography,type CheckboxChangeEvent} from "antd";
import type {ImageProjectExportSettings} from "../../utils/imageToolsProjects.ts";
import {DEFAULT_EXPORT_TRIM_SIDES} from "../../utils/imageToolsExport.ts";

type Props = {
	settings: ImageProjectExportSettings;
	canvas: {width: number; height: number};
	saving: boolean; error: string;
	onCancel: () => void;
	onExport: (settings: ImageProjectExportSettings) => Promise<void>;
};

/** Settings remain a local draft until the user confirms this export. */
export default function ImageExportModal({settings, canvas, saving, error, onCancel, onExport}: Props) {
	const [draft, setDraft] = useState<ImageProjectExportSettings>(() => ({
		format: settings.format, quality: settings.quality, exportName: settings.exportName,
		jpegMatte: settings.jpegMatte ?? "#ffffff", trimTransparent: settings.trimTransparent ?? false,
		trimTransparentSides:{...DEFAULT_EXPORT_TRIM_SIDES,...settings.trimTransparentSides}
	}));
	const willTrim=draft.trimTransparent && Object.values(draft.trimTransparentSides).some(Boolean);
	return <Modal open title="导出图片" okText="导出" cancelText="取消" width={480}
		onOk={() => void onExport(draft)} onCancel={saving ? undefined : onCancel}
		confirmLoading={saving} cancelButtonProps={{disabled: saving}} closable={!saving} keyboard={!saving}
		mask={{closable: false}} destroyOnHidden>
		<Flex vertical gap={18} style={{marginTop: 16}}>
			<label className="image-tools-field"><span>文件名</span><Input aria-label="导出文件名" value={draft.exportName}
				disabled={saving} placeholder="画布" onChange={event => setDraft(previous => ({...previous, exportName: event.target.value}))}/></label>
			<label className="image-tools-field"><span>图片格式</span><Select aria-label="导出格式" value={draft.format} disabled={saving}
				options={[{value: "png", label: "PNG · 保留透明"}, {value: "jpeg", label: "JPEG"}, {value: "webp", label: "WebP · 保留透明"}]}
				onChange={format => setDraft(previous => ({...previous, format}))}/></label>
			{draft.format !== "png" && <div><Typography.Text type="secondary">质量 {draft.quality}%</Typography.Text>
				<Slider aria-label="导出质量" min={1} max={100} value={draft.quality} disabled={saving}
					onChange={quality => setDraft(previous => ({...previous, quality}))}/></div>}
			{draft.format === "jpeg" && <Flex align="center" justify="space-between" gap={12}>
				<Typography.Text>透明区域填充颜色</Typography.Text>
				<ColorPicker aria-label="JPEG透明区域填充颜色" value={draft.jpegMatte} disabledAlpha showText disabled={saving}
					onChange={(_, jpegMatte) => setDraft(previous => ({...previous, jpegMatte}))}/>
			</Flex>}
			<Flex vertical gap={6}>
				<Checkbox checked={draft.trimTransparent} disabled={saving}
					onChange={event => setDraft(previous => ({...previous, trimTransparent: event.target.checked}))}>裁切透明区域</Checkbox>
				{draft.trimTransparent && <Flex gap={16} wrap style={{paddingLeft:24}}>{([["top","上"],["bottom","下"],["left","左"],["right","右"]] as const).map(([key,label])=><Checkbox key={key} checked={draft.trimTransparentSides[key]} disabled={saving}
					onChange={(event:CheckboxChangeEvent)=>setDraft(previous=>({...previous,trimTransparentSides:{...previous.trimTransparentSides,[key]:event.target.checked}}))}>{label}</Checkbox>)}</Flex>}
				<Typography.Text type="secondary" style={{fontSize: 12}}>仅裁去所选方向完全透明的外边缘，不改变项目画布。非完全透明的画布背景不会被裁去。</Typography.Text>
				{draft.format === "jpeg" && willTrim && <Typography.Text type="secondary" style={{fontSize: 12}}>先裁切透明边缘，再填充所选颜色。</Typography.Text>}
			</Flex>
			<Typography.Text type="secondary">画布尺寸：{canvas.width} × {canvas.height} px{willTrim ? "，导出尺寸以裁切后的内容为准" : "，按完整画布导出"}</Typography.Text>
			{error && <Alert type="error" showIcon title={error}/>}
		</Flex>
	</Modal>;
}
