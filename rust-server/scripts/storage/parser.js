import mysql from "node-sql-parser/build/mysql.js";
import sqlite from "node-sql-parser/build/sqlite.js";
import pgsql from "node-sql-parser/build/postgresql.js";
class Parser{
    astify(sql,options){
        const grammar={MySQL:mysql,Sqlite:sqlite,PostgresQL:pgsql}[options.database];
        return new grammar.Parser().astify(sql,options);
    }
}
export default {Parser};
