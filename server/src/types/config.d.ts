export interface SecurityConfig {
	masterPasswordEnabled: boolean;
	masterPasswordSalt: string;
	masterPasswordVerifier: string;
}

export interface RedisConnectionStored {
	id: string;
	name: string;
	host: string;
	port: number;
	db: number;
	username: string;
	passwordEnc: string;
	tls: boolean;
	keyDelimiter?: string;
	createdAt: string;
	updatedAt: string;
}

/** 项目内挂载的一个可访问目录 */
export interface LocalFilesFolder {
	id: string;
	/** 显示名称 */
	name: string;
	/** URL 段，对应 /localFiles/{project}/{alias}/... */
	alias: string;
	rootPath: string;
}

export interface LocalFilesFolderInput {
	id?: string;
	name: string;
	alias: string;
	rootPath: string;
}

export interface LocalFilesProject {
	id: string;
	name: string;
	/** URL 段，对应 /localFiles/{route}/... */
	route: string;
	folders: LocalFilesFolder[];
	createdAt: string;
	updatedAt: string;
	/** @deprecated 旧单目录字段，读取时会迁移到 folders */
	rootPath?: string;
}

export interface LocalFilesProjectInput {
	name: string;
	route: string;
	folders: LocalFilesFolderInput[];
}

export interface ConfigFile {
	version: 1;
	security: SecurityConfig;
	redis: {
		connections: RedisConnectionStored[];
	};
	localFiles?: {
		projects: LocalFilesProject[];
	};
}

export interface RedisConnectionPublic {
	id: string;
	name: string;
	host: string;
	port: number;
	db: number;
	username: string;
	hasPassword: boolean;
	tls: boolean;
	keyDelimiter?: string;
	createdAt: string;
	updatedAt: string;
}

export interface RedisConnectionInput {
	name: string;
	host: string;
	port: number;
	db?: number;
	username?: string;
	password?: string;
	tls?: boolean;
	keyDelimiter?: string;
}
