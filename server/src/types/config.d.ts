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
	enabled: boolean;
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

export interface LocalFilesInbox {
	enabled?: boolean;
	storagePath?: string;
	password?: string;
	passwordHash?: string;
	rev?: number;
	tokenSecret?: string;
}

export interface ConfigFile {
	version: 1;
	localFiles?: {
		projects: LocalFilesProject[];
		inbox?: LocalFilesInbox;
	};
}

