import {useState} from "react";
import {Tabs, Input, InputNumber, Button, Alert, Card, Space, Typography, Flex} from "antd";
import {ArrowLeftOutlined, CopyOutlined, ClearOutlined} from "@ant-design/icons";
import {Link} from "react-router-dom";
import {json} from "../http";

const {TextArea} = Input;

export default function JsonToolsPage() {
  const [activeTab, setActiveTab] = useState<"json" | "base64" | "timestamp">("json");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [space, setSpace] = useState(2);

  const handleJsonFormat = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await json.formatJson({input, space});
      if (res.code === 200) {
        setOutput(res.result || "");
      } else {
        setError(res.message);
        setOutput("");
      }
    } finally {
      setLoading(false);
    }
  };

  const handleBase64Encode = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await json.base64Encode(input);
      if (res.code === 200) {
        setOutput(res.result || "");
      } else {
        setError(res.message || "请求失败");
      }
    } finally {
      setLoading(false);
    }
  };

  const handleBase64Decode = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await json.base64Decode(input);
      if (res.code === 200) {
        setOutput(res.result || "");
      } else {
        setError(res.message || "请求失败");
      }
    } finally {
      setLoading(false);
    }
  };

  const handleTimestamp = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await json.timestamp(input);
      if (res.code === 200) {
        setOutput(`ISO: ${res.result?.iso}\n本地: ${res.result?.local}`);
      } else {
        setError(res.message || "请求失败");
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = () => {
    if (!input.trim()) {
      setError("请输入内容");
      return;
    }
    switch (activeTab) {
      case "json":
        handleJsonFormat();
        break;
      case "base64":
        handleBase64Encode();
        break;
      case "timestamp":
        handleTimestamp();
        break;
    }
  };

  const handleClear = () => {
    setInput("");
    setOutput("");
    setError("");
  };

  const handleCopy = () => {
    if (output) {
      navigator.clipboard.writeText(output);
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
            <Button type="primary" onClick={handleSubmit} loading={loading}>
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
            <Button type="primary" onClick={handleBase64Encode} loading={loading}>
              编码
            </Button>
            <Button onClick={handleBase64Decode} loading={loading}>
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
      key: "timestamp",
      label: "时间戳转换",
      children: (
        <Flex vertical gap="middle" style={{width: "100%"}}>
          <TextArea
            rows={3}
            placeholder="输入 Unix 时间戳 (秒或毫秒)..."
            value={input}
            onChange={(e) => setInput(e.target.value)}
          />
          <Space>
            <Button type="primary" onClick={handleSubmit} loading={loading}>
              转换
            </Button>
            <Button icon={<ClearOutlined/>} onClick={handleClear}>
              清空
            </Button>
          </Space>
        </Flex>
      )
    }
  ];

  return (
    <div style={{padding: 24, maxWidth: 800, margin: "0 auto"}}>
      <Space style={{marginBottom: 16}}>
        <Link to="/">
          <Button icon={<ArrowLeftOutlined/>}>返回</Button>
        </Link>
        <Typography.Title level={4} style={{margin: 0}}>字符串工具</Typography.Title>
      </Space>

      <Tabs
        items={tabItems}
        activeKey={activeTab}
        onChange={(key) => {
          setActiveTab(key as "json" | "base64" | "timestamp");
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