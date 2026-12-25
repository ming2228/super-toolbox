import {MySqlParser} from "dt-sql-parser/dist/lib/mysql/MySqlParser.js";
import {MySQL} from "dt-sql-parser/dist/parser/mysql/index.js";

// Only the editor uses this parser. Retag lexer tokens without rewriting SQL or
// moving source ranges, so validation and hover see the same identifiers.
class MysqlEditorParser extends MySQL {
	protected override createParserFromTokenStream(stream: MySQL["_tokenStream"]) {
		// dt-sql-parser requires TYPE as a keyword in CREATE RESOURCE GROUP <name> TYPE = ...
		const resourceType = stream.LA(1) === MySqlParser.KW_CREATE && stream.LA(2) === MySqlParser.KW_RESOURCE &&
			stream.LA(3) === MySqlParser.KW_GROUP ? stream.LT(5) : undefined;
		for (const token of stream.getTokens()) {
			const typeName = token.type === MySqlParser.KW_TYPE && token !== resourceType;
			const quotedName = token.type === MySqlParser.STRING_LITERAL && token.text?.startsWith("`");
			if (typeName || quotedName) token.type = MySqlParser.ID;
		}
		return super.createParserFromTokenStream(stream);
	}
}

export const mysqlEditorParser = new MysqlEditorParser();
