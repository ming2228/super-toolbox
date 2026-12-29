// Compare authenticated service responses on two independent temporary workspaces.
// Usage: node rust-server/tests/language-compat.mjs /path/to/before /path/to/after
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {startStandalone} from "./standalone.mjs";

// The old CST grouped repeated tokens by kind (e.g. "Record<String Integer, any>").
// Assert complete, corrected declarations for these inputs instead of matching invalid TS.
const correctedJava=new Map([
    ["import java.util.Map; public class Main { Map<String, Integer> costs; }","export interface Main {\n  costs: Record<string, number>;\n}"],
    ["class Mixed { List<List<String>> words; int[][] grid; }","export interface Mixed {\n  words: string[][];\n  grid: number[][];\n}\n\nexport interface Other {\n\n}"],
    ["class B { /* field */ public java.time.Instant time; }","export interface B {\n  time: Instant;\n}"],
    ["public class Item { public List<?> field; }","export interface Item {\n  field: unknown[];\n}"],
    ["public class Item { private List<?> field; }","export interface Item {\n  field: unknown[];\n}"],
    ["class Entry { java.util.Map<String, List<Map<Long, Integer>>> costs; }","export interface Entry {\n  costs: Record<string, Record<number, number>[]>;\n}"],
    ["interface Pair<K,V> { <T extends User> Map<K, T> find(List<? super V> items); }","export interface Pair<K, V> {\n  find<T extends User>(items: unknown[]): Map<K, T>;\n}"],
]);
const java=[
    ["class Entry { java.util.Map<String, List<Map<Long, Integer>>> costs; }"],
    ["interface Pair<K,V> { <T extends User> Map<K, T> find(List<? super V> items); }"],
    ["public class Student { public int age; }"],
    ["class Parent {}", "class Child extends Parent { private String name; }"],
    ["package demo; public interface Named { String getName(); }"],
    ["class Broken { public String ; }"], ["record Point(int x, int y) {}"],
    ["import java.util.Map; public class Main { Map<String, Integer> costs; }"],
    ["package demo; public enum Status { READY, BUSY, DONE }"],
    ["class Customer { @Deprecated private String name; public String getName(){return name;} }"],
    ["class Mixed { List<List<String>> words; int[][] grid; }","class Other {}"],
    ["class StringHolder { String text = \"中文😀\"; }"],
    ["class A { boolean ok; public boolean isOk(){return ok;} }"],
    ["class A {int a;}", "class A {String a;}"],
    ["class Empty {}","class Wrong { void invalid("],
    ["class B { /* field */ public java.time.Instant time; }"],
    ["class A {public void reset() {} public int size(){return 1;}}"],
    ...["byte","short","int","long","float","double","boolean","char","Integer","String","BigDecimal","Date","UUID","List<String>","Set<Integer>","Object","List<?>"].flatMap(type=>
        ["public ","private ","static final "].map(mod=>["public class Item { "+mod+type+" field; }"]))
];
const sql=["SELECT 1","SELECT * FROM users WHERE id = 42 ORDER BY id LIMIT 1","SELECT id, name FROM people WHERE name LIKE '张%'",
    "SELECT '😀;';\nSELECT ","SELECT", "select;select;","show tables", "SELECT 1OFFSET 2",
    "select id from x where id=1OR id=2", "SELECT 1; SELECT 2", "select * from t where type=2 group by name",
    "select * from a join b on a.id=b.id", "select 1 /*", "SELECT 'x;'", "SELECT 'x' +",
    "select from", "select count(*) from items", "SELECT @@version", "DROP TABLE", "CREATE RESOURCE GROUP rg TYPE = USER",
    "select 1 from t where n IS NOT NULL", "SELECT ;".repeat(22),"select * from t where x<>'😀' and y>=1"];
for(const join of ["JOIN","LEFT JOIN","INNER JOIN","RIGHT OUTER JOIN"]){
    for(const clause of [""," WHERE b.qty>0 ORDER BY a.id"," GROUP BY a.id, b.qty LIMIT 10"]){
        sql.push("SELECT a.id,b.qty FROM products AS a "+join+" stock b ON a.id=b.product_id"+clause);
    }
}
sql.push("SELECT * FROM x LEFT JOIN y ON x.id=","SELECT a.id FROM a JOIN b USING (id)","SELECT a.id FROM a JOIN b ON a.id=b.id");
sql.push(
    "SELECT COUNT(*) FROM orders WHERE amount > 0",
    "SELECT category, COUNT(DISTINCT product_id) AS n, ROUND(AVG(price),2), SUM(qty*price) total FROM orders GROUP BY category HAVING COUNT(*)>1 ORDER BY total DESC LIMIT 10",
    "SELECT CASE WHEN amount BETWEEN 1 AND 10 THEN 'low' ELSE 'high' END AS band FROM orders",
    "SELECT u.* FROM users u WHERE u.id NOT IN (SELECT user_id FROM orders) AND EXISTS (SELECT 1 FROM tags t WHERE t.id=u.id)",
    "SELECT x FROM (SELECT 1 AS x UNION ALL SELECT 2) q WHERE x IN (1,2,3)",
    "WITH counts AS (SELECT user_id, COUNT(*) n FROM orders GROUP BY user_id) SELECT * FROM counts WHERE n>1",
    "WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<10) SELECT * FROM nums",
    "SELECT ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC) AS rn, SUM(amount) OVER (PARTITION BY user_id) FROM orders",
    "SELECT DATE_FORMAT(created_at,'%Y'), COALESCE(SUM(amount),0), MIN(amount), MAX(amount) FROM orders GROUP BY YEAR(created_at)",
    "SELECT (SELECT MAX(price) FROM orders) AS highest; SELECT COUNT(*) FROM orders WHERE (amount>0 OR qty>0) AND user_id IS NOT NULL",
    "SELECT COUNT( FROM orders",
    "SELECT COUNT(*) FROM orders WHERE amount >",
    "SELECT * FROM orders WHERE id IN ()",
    "WITH x AS (SELECT id FROM t) DELETE FROM t",
    "SELECT COUNT(*) FROM orders; SELECT bad FROM",
    "SELECT ROW_NUMBER() OVER (ORDER BY) FROM orders",
    "SELECT 1 UNION ALL",
    "SELECT 1 FROM t WHERE id BETWEEN 1",
    "SELECT CASE WHEN amount > 0 THEN 1 FROM orders",
    "SELECT 1 INTO OUTFILE 'fixture.txt'",
    "SELECT 1-- 2",
    "SELECT /*!50000 2 */ 1",
    "SELECT COUNT(*) FROM orders WHERE amount=1OR id=2",
);
async function collect(binary) {
    const dir=await mkdtemp(join(tmpdir(),"toolbox-language-compat-"));
    let child;
    try {
        const {base,service,request}=await startStandalone(dir,{env:{...process.env,SUPER_TOOLBOX_TEST_BIN:binary}});
        child=service;
        const responses=[];
        async function post(path,body){
            const packet=await (await request(base+path,{method:"POST",headers:{"content-type":"application/json","x-super-toolbox-database":"1"},body:JSON.stringify(body)})).json();
            assert.equal(packet.code,200,packet.message);
            responses.push(packet.result);
        }
        for(const group of java)await post("/codeConvert/javaToDts",{sources:group.map(content=>({content}))});
        for(const text of sql)await post("/databaseManager/query/diagnostics",{sql:text});
        return responses;
    }finally{
        if(child&&child.exitCode===null&&!child.signalCode){const exit=once(child,"exit");child.kill();await exit}
        await rm(dir,{recursive:true,force:true});
    }
}
if(process.argv.length===4){
    const before=await collect(process.argv[2]);
    const after=await collect(process.argv[3]);
    const failures=[];
    after.forEach((item,i)=>{
        const expected=correctedJava.get(java[i]?.[0]);
        try{
            assert.deepEqual(item,expected ? {
                dts:"// Generated by super-toolbox — Java → TypeScript declarations (.d.ts)\n"+expected,errors:[]
            } : before[i]);
        }
        catch(e){failures.push({input:[...java,...sql][i],difference:e.message})}
    });
    assert.deepEqual(failures,[]);
    console.log("verified",java.length,"Java batches (including",correctedJava.size,"corrected declarations) and",sql.length,"SQL buffers");
}
