import COS from "cos-nodejs-sdk-v5";
import {getCosAccountSecrets, type CosCustomDomainMap} from "./cosAccountStore.js";

export function customDomainsToRules(customDomain: CosCustomDomainMap, bucket: string): COS.DomainRule[] {
	const rules = customDomain[bucket];
	if (!Array.isArray(rules)) {
		return [];
	}
	return rules.map((item) => ({
		Status: "ENABLED" as const,
		Name: item.name,
		Type: item.type as COS.DomainRule["Type"]
	}));
}

export function getCosClient(connectionId: string): COS {
	const {secretId, secretKey} = getCosAccountSecrets(connectionId);
	return new COS({SecretId: secretId, SecretKey: secretKey});
}
