import { useState } from 'react'
import { Link } from 'react-router-dom'

const API_BASE = 'http://localhost:3000/api'

export default function JsonToolsPage() {
  const [activeTab, setActiveTab] = useState<'json' | 'base64' | 'timestamp'>('json')
  const [input, setInput] = useState('')
  const [output, setOutput] = useState('')
  const [error, setError] = useState('')

  const handleJsonFormat = async () => {
    try {
      const res = await fetch(`${API_BASE}/json-format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input })
      })
      const data = await res.json()
      if (data.success) {
        setOutput(data.result)
        setError('')
      } else {
        setError(data.error)
        setOutput('')
      }
    } catch {
      setError('请求失败')
    }
  }

  const handleBase64Encode = async () => {
    try {
      const res = await fetch(`${API_BASE}/base64-encode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input })
      })
      const data = await res.json()
      setOutput(data.result)
      setError('')
    } catch {
      setError('请求失败')
    }
  }

  const handleBase64Decode = async () => {
    try {
      const res = await fetch(`${API_BASE}/base64-decode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input })
      })
      const data = await res.json()
      if (data.success) {
        setOutput(data.result)
        setError('')
      } else {
        setError(data.error)
        setOutput('')
      }
    } catch {
      setError('请求失败')
    }
  }

  const handleTimestamp = async () => {
    try {
      const res = await fetch(`${API_BASE}/timestamp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input })
      })
      const data = await res.json()
      if (data.success) {
        setOutput(`${data.result.iso}\n${data.result.local}`)
        setError('')
      } else {
        setError(data.error)
        setOutput('')
      }
    } catch {
      setError('请求失败')
    }
  }

  const handleSubmit = () => {
    switch (activeTab) {
      case 'json':
        handleJsonFormat()
        break
      case 'base64':
        handleBase64Encode()
        break
      case 'timestamp':
        handleTimestamp()
        break
    }
  }

  return (
    <div className="container">
      <div className="page-header">
        <Link to="/" className="back-link">&larr; 返回</Link>
        <h1>JSON 工具</h1>
      </div>

      <div className="tabs">
        <button
          className={activeTab === 'json' ? 'active' : ''}
          onClick={() => { setActiveTab('json'); setInput(''); setOutput(''); setError(''); }}
        >
          JSON 格式化
        </button>
        <button
          className={activeTab === 'base64' ? 'active' : ''}
          onClick={() => { setActiveTab('base64'); setInput(''); setOutput(''); setError(''); }}
        >
          Base64 编解码
        </button>
        <button
          className={activeTab === 'timestamp' ? 'active' : ''}
          onClick={() => { setActiveTab('timestamp'); setInput(''); setOutput(''); setError(''); }}
        >
          时间戳转换
        </button>
      </div>

      <div className="editor">
        <textarea
          placeholder={
            activeTab === 'json' ? '输入 JSON 字符串...' :
            activeTab === 'base64' ? '输入文本或 Base64...' :
            '输入 Unix 时间戳...'
          }
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <div className="actions">
          <button className="primary" onClick={handleSubmit}>
            {activeTab === 'json' ? '格式化' : activeTab === 'base64' ? '编码' : '转换'}
          </button>
          {activeTab === 'base64' && (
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
  )
}