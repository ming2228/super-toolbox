import {Link} from "react-router-dom";
import {Button, Flex, Typography} from "antd";
import {ArrowLeftOutlined} from "@ant-design/icons";

export default function QuickSqlPage() {
	return (
		<div className="quick-sql-page">
			<header className="quick-sql-page-header">
				<Flex align="center" gap="middle">
					<Link to="/">
						<Button icon={<ArrowLeftOutlined />}>返回</Button>
					</Link>
					<Typography.Title level={4} style={{margin: 0}}>
						快速 SQL
					</Typography.Title>
				</Flex>
			</header>
			<Flex className="quick-sql-page-body" gap={12}>
				<div className="quick-sql-col-projects">项目</div>
				<div className="quick-sql-col-tree">文件树</div>
				<Flex vertical className="flex-1" style={{minHeight: 0}}>
					<div className="flex-1">编辑器</div>
					<div className="quick-sql-schema">表结构</div>
				</Flex>
			</Flex>
		</div>
	);
}
