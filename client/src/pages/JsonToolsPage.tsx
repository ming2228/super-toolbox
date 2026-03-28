import {useState} from "react";
import {Link} from "react-router-dom";
import {json} from "../http";

export default function JsonToolsPage() {
  const [activeTab, setActiveTab] = useState<"json" | "base64" | "timestamp">("json");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [error, setError] = useState("");

  const handleJsonFormat = async () => {
    json.formatJson({input}).then(res => {
      if (res.success) {
        setOutput(res.result);
        setError("");
      } else {
        setError(res.message);
        setOutput("");
      }
    });
  };

  const handleBase64Encode = async () => {
    json.base64Encode(input).then(res => {
      if (res.success) {
        setOutput(res.result);
        setError("");
      } else {
        setError(res.message || "请求失败");
      }
    });
  };

  const handleBase64Decode = async () => {
    json.base64Decode(input).then(res => {
      if (res.success) {
        setOutput(res.result);
        setError("");
      } else {
        setError(res.message || "请求失败");
      }
    });
  };

  const handleTimestamp = async () => {
    json.timestamp(input).then(res => {
      if (res.success) {
        setOutput(`${res.result.iso}\n${res.result.local}`);
        setError("");
      } else {
        setError(res.message || "请求失败");
      }
    });
  };

  const handleSubmit = () => {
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

  return (
    <div className="container">
      <div className="page-header">
        <Link to="/" className="back-link">&larr; 返回</Link>
        <h1>JSON 工具</h1>
      </div>

      <div className="tabs">
        <button
          className={activeTab === "json" ? "active" : ""}
          onClick={() => {
            setActiveTab("json");
            setInput("");
            setOutput("");
            setError("");
          }}
        >
          JSON 格式化
        </button>
        <button
          className={activeTab === "base64" ? "active" : ""}
          onClick={() => {
            setActiveTab("base64");
            setInput("");
            setOutput("");
            setError("");
          }}
        >
          Base64 编解码
        </button>
        <button
          className={activeTab === "timestamp" ? "active" : ""}
          onClick={() => {
            setActiveTab("timestamp");
            setInput("");
            setOutput("");
            setError("");
          }}
        >
          时间戳转换
        </button>
      </div>

      <div className="editor">
        <textarea
          placeholder={
            activeTab === "json" ? "输入 JSON 字符串..." :
              activeTab === "base64" ? "输入文本或 Base64..." :
                "输入 Unix 时间戳..."
          }
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <div className="actions">
          <button className="primary" onClick={handleSubmit}>
            {activeTab === "json" ? "格式化" : activeTab === "base64" ? "编码" : "转换"}
          </button>
          {activeTab === "base64" && (
            <button onClick={handleBase64Decode}>解码</button>
          )}
        </div>
        {error && <div className="error">{error}</div>}
        {output && (
          <div className="output">
            <pre>{output}</pre>
          </div>
        )}
      </div>
    </div>
  );
}