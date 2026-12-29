import assert from "node:assert/strict";
import {createCipheriv,createDecipheriv,randomBytes,scryptSync} from "node:crypto";

// Independent .ntshare wire-format check for the Rust import and export endpoints.
const key=password=>scryptSync(password,"node-tools-vault-v1",32,{N:16384,r:8,p:1});

export function sealShareInner(inner,password){
    const iv=randomBytes(12);
    const cipher=createCipheriv("aes-256-gcm",key(password),iv);
    const body=cipher.update(JSON.stringify(inner),"utf8");
    const tail=cipher.final();
    const ciphertext=Buffer.concat([iv,cipher.getAuthTag(),body,tail]).toString("base64");
    return {format:"node-tools-share",innerVersion:inner.http?2:1,ciphertext};
}

export function openShareInner(envelope,password){
    assert.ok(["node-tools-share","super-toolbox-share"].includes(envelope.format));
    const data=Buffer.from(envelope.ciphertext,"base64");
    const decipher=createDecipheriv("aes-256-gcm",key(password),data.subarray(0,12));
    decipher.setAuthTag(data.subarray(12,28));
    const inner=JSON.parse(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString("utf8"));
    assert.equal(envelope.innerVersion,inner.http?2:1);
    return inner;
}
