import {useRef, useState} from "react";
import {Tabs, Input, InputNumber, Button, Alert, Card, Space, Typography, Flex, Segmented, message} from "antd";
import {CopyOutlined, ClearOutlined} from "@ant-design/icons";
import {json} from "../http";
import type {TimestampUnit} from "../http/json.ts";
import {copyToClipboard} from "../utils/utils.ts";

const {TextArea} = Input;
type TimeDirection = "fromTimestamp" | "toTimestamp";

export default function JsonToolsPage() {
  const [activeTab, setActiveTab] = useState("json");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [space, setSpace] = useState(2);
  const [timeDirection, setTimeDirection] = useState<TimeDirection>("fromTimestamp");
  const [timeUnits, setTimeUnits] = useState<Record<TimeDirection, TimestampUnit>>({fromTimestamp: "ms", toTimestamp: "ms"});
  const operationRef = useRef(0);
  const timeUnit = timeUnits[timeDirection];

  const clearResult = () => {
    operationRef.current += 1;
    setOutput("");
    setError("");
    setLoading(false);
  };

  const handleClear = () => {
    setInput("");
    clearResult();
  };

  async function runTool<T>(request: () => Promise<AppClient.Result<T>>, render = (value: T) => String(value ?? "")) {
    const operation = ++operationRef.current;
    setLoading(true);
    setError("");
    setOutput("");
    try {
      const res = await request();
      if (operation !== operationRef.current) return;
      if (res.code === 200 && res.success) setOutput(render(res.result));
      else setError(res.message || "请求失败");
    } finally {
      if (operation === operationRef.current) setLoading(false);
    }
  }

  const hasInput = () => {
    if (input.trim()) return true;
    clearResult();
    setError("请输入内容");
    return false;
  };

  const handleTimeConvert = () => {
    if (!hasInput()) return;
    if (timeDirection === "fromTimestamp") {
      void runTool(() => json.timestamp(input, timeUnit), ({iso, local}) => ["ISO: " + iso, "本地: " + local].join("\n"));
    } else {
      void runTool(() => json.timeToTimestamp(input, timeUnit));
    }
  };

  const handleCopy = async () => {
    try {
      await copyToClipboard(output);
      message.success("已复制");
    } catch {
      message.error("复制失败");
    }
  };

  const tabItems = [
    {
      key: "json",
      label: "JSON 格式化",
      children: (
        <Flex vertical gap="middle" style={{width: "100%"}}>
          <Space>
            <Typography.Text>缩进空格:</Typography.Text>
            <InputNumber
              min={0}
              max={10}
              value={space}
              onChange={(v) => setSpace(typeof v === "number" ? v : 2)}
              style={{width: 80}}
            />
          </Space>
          <TextArea
            rows={8}
            placeholder="输入 JSON 字符串..."
            value={input}
            onChange={(e) => setInput(e.target.value)}
          />
          <Space>
            <Button type="primary" onClick={() => hasInput() && void runTool(() => json.formatJson({input, space}))} loading={loading}>
              格式化
            </Button>
            <Button icon={<ClearOutlined/>} onClick={handleClear}>
              清空
            </Button>
          </Space>
        </Flex>
      )
    },
    {
      key: "base64",
      label: "Base64 编解码",
      children: (
        <Flex vertical gap="middle" style={{width: "100%"}}>
          <TextArea
            rows={8}
            placeholder="输入文本或 Base64 字符串..."
            value={input}
            onChange={(e) => setInput(e.target.value)}
          />
          <Space>
            <Button type="primary" onClick={() => void runTool(() => json.base64Encode(input))} loading={loading}>
              编码
            </Button>
            <Button onClick={() => void runTool(() => json.base64Decode(input))} loading={loading}>
              解码
            </Button>
            <Button icon={<ClearOutlined/>} onClick={handleClear}>
              清空
            </Button>
          </Space>
        </Flex>
      )
    },
    {
      key: "time",
      label: "时间工具",
      children: (
        <Flex vertical gap="middle" style={{width: "100%"}}>
          <Flex align="center" gap="middle" wrap>
            <Segmented<TimeDirection>
              aria-label="转换方向"
              value={timeDirection}
              options={[
                {label: "时间戳转时间", value: "fromTimestamp"},
                {label: "时间转时间戳", value: "toTimestamp"}
              ]}
              onChange={(direction) => {
                setTimeDirection(direction);
                handleClear();
              }}
            />
            <Space>
              <Typography.Text>{timeDirection === "fromTimestamp" ? "输入单位" : "输出单位"}</Typography.Text>
              <Segmented<TimestampUnit>
                aria-label="时间戳单位"
                value={timeUnit}
                options={[{label: "毫秒", value: "ms"}, {label: "秒", value: "s"}]}
                onChange={(unit) => {
                  setTimeUnits((previous) => ({...previous, [timeDirection]: unit}));
                  clearResult();
                }}
              />
            </Space>
          </Flex>
          <TextArea
            rows={3}
            placeholder={timeDirection === "fromTimestamp"
              ? "输入 Unix 时间戳（" + (timeUnit === "ms" ? "毫秒" : "秒") + "）"
              : "例如 2026-12-02 13:38:49 或 2026-12-02T05:38:49.354Z"}
            value={input}
            onChange={(e) => setInput(e.target.value)}
          />
          {timeDirection === "toTimestamp" && (
            <Typography.Text type="secondary">自动识别日期格式。未写时区时按服务端本地时间解析，只输入年或年月时取该年或该月的起始时间。</Typography.Text>
          )}
          <Space>
            <Button type="primary" onClick={handleTimeConvert} loading={loading}>
              转换
            </Button>
            <Button icon={<ClearOutlined/>} onClick={handleClear}>
              清空
            </Button>
          </Space>
        </Flex>
      )
    },
    {
      key: "snowflake",
      label: "雪花 ID",
      children: <Button type="primary" onClick={() => void runTool(json.snowflake)} loading={loading}>生成雪花 ID</Button>
    },
    {
      key: "uuid",
      label: "UUID",
      children: <Button type="primary" onClick={() => void runTool(json.uuid)} loading={loading}>生成 UUID</Button>
    }
  ];

  return (
    <div className="page-container">
      <Typography.Title level={4} style={{marginBottom: 16}}>字符串工具</Typography.Title>

      <Tabs
        items={tabItems}
        activeKey={activeTab}
        onChange={(key) => {
          setActiveTab(key);
          handleClear();
        }}
      />

      {error && <Alert type="error" message={error} style={{marginTop: 16}}/>}

      {output && (
        <Card
          title="结果"
          style={{marginTop: 16}}
          extra={<Button icon={<CopyOutlined/>} onClick={handleCopy}>复制</Button>}
        >
          <pre style={{margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-all"}}>{output}</pre>
        </Card>
      )}
    </div>
  );
}
