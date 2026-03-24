import { Link } from 'react-router-dom'

const menuItems = [
  {
    path: '/json-tools',
    title: 'JSON 工具',
    description: 'JSON 格式化、Base64 编解码、时间戳转换',
  },
  {
    path: '/tencent-cos',
    title: '腾讯 COS',
    description: '腾讯云对象存储管理，文件上传、列表、删除',
  },
]

export default function HomePage() {
  return (
    <div className="container">
      <h1>Node Tools</h1>
      <p className="subtitle">工具集</p>
      <div className="menu-list">
        {menuItems.map((item) => (
          <Link to={item.path} key={item.path} className="menu-item">
            <h2>{item.title}</h2>
            <p>{item.description}</p>
          </Link>
        ))}
      </div>
    </div>
  )
}