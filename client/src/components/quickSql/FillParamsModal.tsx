import {useEffect} from "react";
import {Form, Input, Modal, Typography} from "antd";
import type {SqlParamDef} from "../../utils/sqlPlaceholders.ts";
import {jdbcTypeKind, validateParamValue} from "../../utils/sqlPlaceholders.ts";

type FillParamsModalProps = {
	open: boolean;
	params: SqlParamDef[];
	initialValues: Record<string, string>;
	onCancel: () => void;
	onOk: (values: Record<string, string>) => void;
};

function hintFor(jdbcType: string | null): string {
	switch (jdbcTypeKind(jdbcType)) {
		case "number":
			return "数字，空则为 NULL";
		case "boolean":
			return "true / false / 1 / 0，空则为 NULL";
		case "date":
			return "日期时间，空则为 NULL";
		case "null":
			return "将替换为 NULL";
		case "string":
			return "字符串，不必手写引号；空则为 NULL";
		default:
			return "按内容推断类型；空则为 NULL";
	}
}

type FormValues = {values: string[]};

export default function FillParamsModal({open, params, initialValues, onCancel, onOk}: FillParamsModalProps) {
	const [form] = Form.useForm<FormValues>();

	useEffect(() => {
		if (!open) return;
		form.setFieldsValue({values: params.map((p) => initialValues[p.name] ?? "")});
		// 只在打开时灌入上次实参，避免父组件重渲染把正在输入的值冲掉
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open]);

	const handleOk = async () => {
		const {values = []} = await form.validateFields();
		const out: Record<string, string> = {};
		params.forEach((p, i) => {
			out[p.name] = String(values[i] ?? "");
		});
		onOk(out);
	};

	return (
		<Modal title="填写实参后复制" open={open} onCancel={onCancel} onOk={() => void handleOk()} destroyOnHidden>
			<Typography.Paragraph type="secondary" style={{marginTop: 0}}>
				按 MyBatis 占位符 <Typography.Text code>{"#{name,jdbcType=VARCHAR,备注}"}</Typography.Text>{" "}
				替换为可执行字面量，编辑器中的型参不会被改写。
			</Typography.Paragraph>
			<Form form={form} layout="vertical">
				{params.map((p, i) => (
					<Form.Item
						key={`${p.name}:${i}`}
						name={["values", i]}
						label={p.remark ? `${p.name}（${p.remark}）` : p.name}
						extra={hintFor(p.jdbcType)}
						rules={[
							{
								validator: async (_, v: string) => {
									const err = validateParamValue(String(v ?? ""), p.jdbcType);
									if (err) return Promise.reject(new Error(err));
								}
							}
						]}
					>
						<Input addonAfter={p.jdbcType ?? "自动"} allowClear autoComplete="off" />
					</Form.Item>
				))}
			</Form>
		</Modal>
	);
}
