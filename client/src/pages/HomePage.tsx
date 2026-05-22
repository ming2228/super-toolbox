import { Card, Typography, Space, Flex } from 'antd'
import { Link } from 'react-router-dom'
import { CodeOutlined, CloudOutlined, FontSizeOutlined } from '@ant-design/icons'

const { Title, Text } = Typography

const menuItems = [
  {
    path: '/json-tools',
    title: '字符串工具',
    description: 'JSON 格式化、Base64 编解码、时间戳转换',
    icon: CodeOutlined,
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
    description: '批量将 SVG 图标转换为 iconfont 字体包（woff2/woff/ttf/css）',
    icon: FontSizeOutlined,
  }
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