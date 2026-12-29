import {readFileSync} from "node:fs";
export default readFileSync(new URL("../../../src/storage/redis/native/delete_list.lua", import.meta.url), "utf8");
