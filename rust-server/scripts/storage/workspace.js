import {
    CIPHER_ID_CANARY, getCipher, getConfigContent, isUserKeyEnabled,
    setUserKeyEnabled, upsertCipher, upsertConfig
} from "../core/utils/vaultDb.ts";
import {setWorkspaceSession} from "../core/utils/vaultSession.ts";
import {VAULT_CANARY_PLAIN, vaultDecrypt, vaultEncrypt} from "./native.js";

// Rust rejects nonempty, unversioned databases before schema initialization.
// Provision a new workspace or verify the key of an existing account.
export function initializeWorkspace(verified=false){
    const key=host.userDataKey();
    // Native bootstrap already checked this open connection in a transaction.
    if(verified && key){
        setWorkspaceSession(key);
        return true;
    }
    const version=getConfigContent("user_data_key_version");
    if(!key && version===null)return false;
    if(!/^[a-fA-F0-9]{64}$/.test(key))throw Error("缺少用户数据密钥");
    if(version===null){
        upsertCipher(CIPHER_ID_CANARY,vaultEncrypt(VAULT_CANARY_PLAIN,key));
        setUserKeyEnabled(true);
        upsertConfig("user_data_key_version","1","用户数据密钥版本");
    }else if(version!=="1"){
        throw Error("不支持的用户数据密钥版本");
    }
    const canary=getCipher(CIPHER_ID_CANARY);
    if(!isUserKeyEnabled() || !canary || vaultDecrypt(canary,key)!==VAULT_CANARY_PLAIN)
        throw Error("用户数据密钥校验失败");
    setWorkspaceSession(key);
    return true;
}
