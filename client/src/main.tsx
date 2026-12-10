import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Routes, Route } from 'react-router-dom'
import { App, ConfigProvider, theme } from 'antd'
import 'antd/dist/reset.css'
import './index.css'
import './App.css'
import AppLayout from './layout/AppLayout'
import LanShareBrowsePage from './pages/LanShareBrowsePage'
import LanReceivePage from './pages/LanReceivePage'
import GlobalVaultHandler from './components/GlobalVaultHandler'
import {preventBrowserPageShortcuts} from './utils/preventBrowserPageShortcuts'

preventBrowserPageShortcuts()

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
            <Route path="/lan-upload" element={<LanReceivePage />} />
            <Route path="/lan-receive" element={<Navigate to="/lan-upload" replace />} />
            <Route path="/share/:project/*" element={<LanShareBrowsePage />} />
            <Route path="/share/:project" element={<LanShareBrowsePage />} />
            <Route path="*" element={<AppLayout />} />
          </Routes>
        </BrowserRouter>
      </App>
    </ConfigProvider>
  </StrictMode>,
)
