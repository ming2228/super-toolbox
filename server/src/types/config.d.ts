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

export interface ConfigFile {
	version: 1;
	security: SecurityConfig;
	redis: {
		connections: RedisConnectionStored[];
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
