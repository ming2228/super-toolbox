import { Card, Typography, Space, Flex } from 'antd'
import { Link } from 'react-router-dom'
import { CodeOutlined, CloudOutlined, CloudSyncOutlined, FontSizeOutlined, DatabaseOutlined, EditOutlined, SwapOutlined, ShareAltOutlined, FileTextOutlined } from '@ant-design/icons'

const { Title, Text } = Typography

const menuItems = [
  {
    path: '/json-tools',
    title: '字符串工具',
    description: 'JSON 格式化、Base64 编解码、时间戳转换',
    icon: CodeOutlined,
  },
  {
    path: '/json-editor',
    title: 'JSON 编辑器',
    description: '树形/文本双模式编辑，导入导出，IndexedDB 持久化',
    icon: EditOutlined,
  },
  {
    path: '/tencent-cos',
    title: '腾讯 COS',
    description: '腾讯云对象存储管理，文件上传、列表、删除',
    icon: CloudOutlined,
  },
  {
    path: '/iconfont',
    title: 'SVG → Iconfont',
    description: 'SVG 转 iconfont；中文文字转 path 版 SVG（opentype.js）',
    icon: FontSizeOutlined,
  },
  {
    path: '/redis',
    title: 'Redis 管理',
    description: 'Redis 连接管理，五种数据类型增删改查',
    icon: DatabaseOutlined,
  },
  {
    path: '/code-convert',
    title: '代码转换',
    description: 'Java 源码转换为 TypeScript 声明文件（.d.ts）',
    icon: SwapOutlined,
  },
  {
    path: '/db-migrate',
    title: '数据库迁移',
    description: 'MySQL 架构与表数据迁移，支持按表筛选与后台进度',
    icon: CloudSyncOutlined,
  },
  {
    path: '/lan-share',
    title: '局域网共享',
    description: '按项目配置本地目录与访问路由，供局域网浏览与视频播放',
    icon: ShareAltOutlined,
  },
  {
    path: '/document-viewer',
    title: '文档阅读',
    description: 'PDF / DOCX / DOC 本地预览（DOC 走服务端转换）',
    icon: FileTextOutlined,
  },
]

export default function HomePage() {
  return (
    <div className="page-container">
      <Flex vertical align="center" gap="large" style={{ paddingTop: 40 }}>
        <Title level={2}>Node Tools</Title>
        <Text type="secondary">工具集</Text>

        <Space orientation="vertical" size="large" style={{ width: '100%', maxWidth: 600 }}>
          {menuItems.map((item) => (
            <Link to={item.path} key={item.path} style={{ textDecoration: 'none' }}>
              <Card
                hoverable
                style={{ cursor: 'pointer' }}
              >
                <Flex align="center" gap="middle">
                  <item.icon style={{ fontSize: 32, color: '#1677ff' }} />
                  <Flex vertical gap={4}>
                    <Text strong style={{ fontSize: 18 }}>{item.title}</Text>
                    <Text type="secondary">{item.description}</Text>
                  </Flex>
                </Flex>
              </Card>
            </Link>
          ))}
        </Space>
      </Flex>
    </div>
  )
}