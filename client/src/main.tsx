import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { App, ConfigProvider, theme } from 'antd'
import 'antd/dist/reset.css'
import './index.css'
import './App.css'
import VaultPage from './pages/VaultPage'
import JsonToolsPage from './pages/JsonToolsPage'
import JsonEditorPage from './pages/JsonEditorPage'
import TencentCosPage from './pages/TencentCosPage'
import IconfontPage from './pages/IconfontPage'
import RedisPage from './pages/RedisPage'
import CodeConvertPage from './pages/CodeConvertPage'
import DbMigratePage from './pages/DbMigratePage'
import LanShareConfigPage from './pages/LanShareConfigPage'
import LanShareBrowsePage from './pages/LanShareBrowsePage'
import DocumentViewerPage from './pages/DocumentViewerPage'
import QuickSqlPage from './pages/QuickSqlPage'
import GlobalVaultHandler from './components/GlobalVaultHandler'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConfigProvider
      theme={{
        algorithm: theme.darkAlgorithm,
        token: {
          colorPrimary: '#1677ff',
          borderRadius: 6,
        },
      }}
    >
      <App>
        <GlobalVaultHandler />
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<VaultPage />} />
            <Route path="/json-tools" element={<JsonToolsPage />} />
            <Route path="/json-editor" element={<JsonEditorPage />} />
            <Route path="/tencent-cos" element={<TencentCosPage />} />
            <Route path="/iconfont" element={<IconfontPage />} />
            <Route path="/redis" element={<RedisPage />} />
            <Route path="/code-convert" element={<CodeConvertPage />} />
            <Route path="/db-migrate" element={<DbMigratePage />} />
            <Route path="/lan-share" element={<LanShareConfigPage />} />
            <Route path="/share/:project/*" element={<LanShareBrowsePage />} />
            <Route path="/share/:project" element={<LanShareBrowsePage />} />
            <Route path="/document-viewer" element={<DocumentViewerPage />} />
            <Route path="/quick-sql" element={<QuickSqlPage />} />
          </Routes>
        </BrowserRouter>
      </App>
    </ConfigProvider>
  </StrictMode>,
)