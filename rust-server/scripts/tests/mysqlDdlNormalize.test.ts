import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {splitCreateTableAndForeignKeys, stripDefiner} from "../core/utils/mysqlDdlNormalize.ts";

describe("stripDefiner", () => {
	it("removes DEFINER clause", () => {
		const input = "CREATE DEFINER=`root`@`localhost` PROCEDURE `p`() BEGIN SELECT 1; END";
		const {sql, changed} = stripDefiner(input);
		assert.equal(changed, true);
		assert.match(sql, /^CREATE PROCEDURE/);
		assert.doesNotMatch(sql, /DEFINER/);
	});

	it("leaves SQL without DEFINER unchanged", () => {
		const input = "CREATE PROCEDURE `p`() BEGIN SELECT 1; END";
		const {sql, changed} = stripDefiner(input);
		assert.equal(changed, false);
		assert.equal(sql, input);
	});
});

describe("splitCreateTableAndForeignKeys", () => {
	it("strips inline FOREIGN KEY constraints into ALTER statements", () => {
		const ddl = `CREATE TABLE \`child\` (
  \`id\` int NOT NULL,
  \`parent_id\` int DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`fk_parent\` (\`parent_id\`),
  CONSTRAINT \`fk_parent\` FOREIGN KEY (\`parent_id\`) REFERENCES \`parent\` (\`id\`)
) ENGINE=InnoDB`;
		const {createTable, foreignKeys} = splitCreateTableAndForeignKeys(ddl);
		assert.doesNotMatch(createTable, /FOREIGN KEY/);
		assert.doesNotMatch(createTable, /CONSTRAINT `fk_parent`/);
		assert.equal(foreignKeys.length, 1);
		assert.match(foreignKeys[0], /ALTER TABLE `child` ADD CONSTRAINT `fk_parent` FOREIGN KEY/);
		assert.match(createTable, /PRIMARY KEY/);
		assert.match(createTable, /KEY `fk_parent`/);
	});

	it("captures ON DELETE SET NULL fully in ALTER statement", () => {
		const ddl = `CREATE TABLE \`child\` (
  \`id\` int NOT NULL,
  \`parent_id\` int DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  CONSTRAINT \`fk_parent\` FOREIGN KEY (\`parent_id\`) REFERENCES \`parent\` (\`id\`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB`;
		const {createTable, foreignKeys} = splitCreateTableAndForeignKeys(ddl);
		assert.doesNotMatch(createTable, /FOREIGN KEY/);
		assert.doesNotMatch(createTable, /ON DELETE/);
		assert.equal(foreignKeys.length, 1);
		assert.match(foreignKeys[0], /ON DELETE SET NULL/);
		assert.match(foreignKeys[0], /ON UPDATE CASCADE/);
	});
});
