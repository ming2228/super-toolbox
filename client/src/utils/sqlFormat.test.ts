import assert from "node:assert/strict";
import test from "node:test";
import {format} from "sql-formatter";
import {formatSql} from "./sqlFormat.ts";

function mysql(sql: string) {
	const formatted = formatSql(sql, "mysql");
	assert.equal(formatSql(formatted, "mysql"), formatted, "formatting twice must preserve identifiers");
	return formatted.replace(/\s+/g, " ");
}

test("MySQL quotes keyword columns, tables and aliases without inferring qualifiers", () => {
	assert.equal(mysql("select type, u.Type as group, u.order from User u where type=1 order by u.type desc"),
		"SELECT `type`, u.`Type` AS `group`, u.`order` FROM `User` u WHERE `type` = 1 ORDER BY u.`type` DESC");
	assert.equal(mysql("select Type.type value, o.key from type Type left join shop.order o on Type.type=o.type"),
		"SELECT `Type`.`type` `value`, o.`key` FROM `type` `Type` LEFT JOIN shop.`order` o ON `Type`.`type` = o.`type`");
	assert.equal(mysql("select * from bzg_mini_shop u where create_time=1"),
		"SELECT * FROM bzg_mini_shop u WHERE create_time = 1");
});

test("MySQL isolates subqueries, CTEs, UNION arms, USING and DML lists", () => {
	const sql = mysql("with type as (select u.type from user u) select type.type from type " +
		"where exists(select 1 from (select type from orders) as value where value.type=type.type) " +
		"union all select type from users join orders using(type)");
	assert.match(sql, /WITH `type` AS \( SELECT u\.`type` FROM `user` u \) SELECT `type`\.`type` FROM `type`/);
	assert.match(sql, /AS `value` WHERE `value`\.`type` = `type`\.`type`/);
	assert.match(sql, /UNION ALL SELECT `type` FROM users JOIN orders USING \(`type`\)/);
	assert.equal(mysql("insert into order(type,value) values(?,?); update user set type=? where id=?"),
		"INSERT INTO `order` (`type`, `value`) VALUES (?, ?); UPDATE `user` SET `type` = ? WHERE id = ?");
});

test("MySQL leaves quoted names, strings, comments, parameters and variables intact", () => {
	const formatted = mysql("select `TyPe`, `a``type`, 'type', \"type\", @type, @@session.type, :type, ${type}, " +
		"#{type, jdbcType=VARCHAR}, type /* type */ from users -- type\nwhere type=? # type");
	for (const piece of ["`TyPe`", "`a``type`", "'type'", '"type"', "@type", "@@session.type", ":type", "${type}",
		"#{type, jdbcType=VARCHAR}", "/* type */", "-- type", "# type", "WHERE `type` = ?"]) {
		assert.ok(formatted.includes(piece), formatted);
	}
});

test("MySQL preserves syntax, functions, literal values, data types and interval units", () => {
	const examples = [
		"select u.*, count(*), rank() over (partition by id order by name desc) from users u group by id having count(*)>0",
		"select cast(id as signed), convert(id, date), timestampdiff(day,created,now()), current_timestamp + interval 1 day from users",
		"select extract(year from current_date), extract(day from date '2026-12-01'), trim('x' from current_user)",
		"select case when id is null then false else true end, date '2026-12-01' from dual",
		"select * from users where exists(select 1 from orders) and id between 1 and 10 for update",
		"set autocommit=0; create table users(id int, primary key(id), index idx(id))",
		"select trim(both 'x' from name), current_date as d, null as n from users where id not between 1 and 9 and name not like 'a%'",
		"select sum(id) over (order by id rows between unbounded preceding and current row) from users"
	];
	for (const sql of examples) assert.ok(!mysql(sql).includes("`"), sql);
	assert.equal(mysql("select n*type, count(type) from users"), "SELECT n * `type`, count(`type`) FROM users");
});

test("other dialects retain their existing formatting rules", () => {
	const sql = "select type, u.type from users u where type='type'";
	for (const dialect of ["pgsql", "sqlite"] as const) {
		const language = dialect === "pgsql" ? "postgresql" : dialect;
		assert.equal(formatSql(sql, dialect), format(sql, {language, keywordCase: "upper", tabWidth: 2, linesBetweenQueries: 1}));
	}
});
