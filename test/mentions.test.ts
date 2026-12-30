import { describe, expect, it } from "vitest";
import { isAgentHandle, parseMentions, toolGroup } from "../app/src/mentions.js";

describe("parseMentions", () => {
  it.each<[string, string[]]>([
    ["hey @alice", ["alice"]],
    ["@alice, @bob: go", ["alice", "bob"]],
    ["(@alice) and @alice again", ["alice"]],
    ["@Alice.", ["alice"]],
    ["thanks @build-bot_2!", ["build-bot_2"]],
    ["ends with dash @alice-", ["alice"]],
    ["mail me at sam@example.com", []],
    ["see https://x.test/@alice", []],
    ["npm i @scope/pkg then ask @bob", ["scope", "bob"]],
    ["run `@alice` please", []],
    ["```\n@alice\n```\n@bob", ["bob"]],
    ["```\n@alice never closed", []],
    ["> @alice said hi\n@bob look", ["bob"]],
    ["no mentions", []],
    ["@", []],
  ])("%j mentions %j", (text, expected) => expect(parseMentions(text)).toEqual(expected));
});

describe("isAgentHandle", () => {
  it.each(["a", "claude-code", "bot_1", "x".repeat(32)])("accepts %s", (handle) => expect(isAgentHandle(handle)).toBe(true));
  it.each(["", "Owner Bot", "-a", "a-", "UPPER", "x".repeat(33), "owner", "here", "a.b"])("refuses %j", (handle) =>
    expect(isAgentHandle(handle)).toBe(false),
  );
});

describe("toolGroup", () => {
  it.each([
    ["claude-code", "claude-code"],
    ["constructors", "constructors"],
    ["2nd", "_2nd"],
    ["constructor", "_constructor"],
    ["prototype", "_prototype"],
  ])("puts %s under %s", (handle, group) => expect(toolGroup(handle)).toBe(group));
});
