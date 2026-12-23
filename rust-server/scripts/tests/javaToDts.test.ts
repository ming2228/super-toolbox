import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {javaSourcesToDts, javaTypeToTs} from "../core/utils/javaToDts.ts";

describe("javaTypeToTs", () => {
	it("maps primitives and List", () => {
		assert.equal(javaTypeToTs("int"), "number");
		assert.equal(javaTypeToTs("String"), "string");
		assert.equal(javaTypeToTs("List<String>"), "string[]");
		assert.equal(javaTypeToTs("Map<String, Integer>"), "Record<string, number>");
	});
});

describe("javaSourcesToDts", () => {
	it("converts class, interface, enum into one namespace", () => {
		const {dts, errors} = javaSourcesToDts([
			{
				content: `
package com.app;
public class User {
  private String name;
  public int getAge() { return 0; }
}
interface Named { String getName(); }
enum Role { ADMIN, USER }
`
			}
		]);
		assert.equal(errors.length, 0);
		assert.match(dts, /declare namespace com\.app/);
		assert.match(dts, /export interface User/);
		assert.match(dts, /name: string/);
		assert.doesNotMatch(dts, /getAge\(\)/);
		assert.match(dts, /export interface Named/);
		assert.match(dts, /getName\(\): string/);
		assert.match(dts, /export enum Role/);
		assert.match(dts, /ADMIN/);
	});

	it("merges multiple files into one output", () => {
		const {dts, errors} = javaSourcesToDts([
			{content: "package a; public class Foo {}"},
			{content: "package a; public class Bar {}"}
		]);
		assert.equal(errors.length, 0);
		assert.match(dts, /export interface Foo/);
		assert.match(dts, /export interface Bar/);
	});

	it("reports parse errors per file", () => {
		const {errors} = javaSourcesToDts([{name: "bad.java", content: "public class {"}]);
		assert.equal(errors.length, 1);
		assert.match(errors[0].message, /./);
	});

	it("drops extends/implements when super type is not in batch", () => {
		const {dts, errors} = javaSourcesToDts([
			{
				content: `
package com.app;
public class User implements Serializable, Cloneable {
  private String name;
}
`
			}
		]);
		assert.equal(errors.length, 0);
		assert.match(dts, /export interface User/);
		assert.doesNotMatch(dts, /extends/);
		assert.doesNotMatch(dts, /Serializable/);
	});

	it("keeps extends when super type is defined in another file", () => {
		const {dts, errors} = javaSourcesToDts([
			{content: "package com.app; public class Base { private int id; }"},
			{
				content: `
package com.app;
public class User extends Base {
  private String name;
}
`
			}
		]);
		assert.equal(errors.length, 0);
		assert.match(dts, /export interface User extends Base/);
	});

	it("drops extends Base when Base is missing from batch", () => {
		const {dts} = javaSourcesToDts([
			{
				content: `
public class User extends Base {
  private String name;
}
`
			}
		]);
		assert.match(dts, /export interface User \{/);
		assert.doesNotMatch(dts, /extends Base/);
	});
});
