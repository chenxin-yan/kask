import { describe, expect, test } from "bun:test";
import {
  formatTerminalIdentifier,
  formatTerminalValue,
  sanitizeTerminalLine,
  sanitizeTerminalText,
  trimChar,
  trimEndChar,
  trimEndChars,
  trimStartChar,
} from "./text";

describe("core/text helpers", () => {
  test("trims leading, trailing, and adversarial repeated chars linearly", () => {
    expect(trimStartChar("///foo///", "/")).toBe("foo///");
    expect(trimEndChar("///foo///", "/")).toBe("///foo");
    expect(trimEndChars(".git. . ", ". ")).toBe(".git");
    expect(trimChar("///foo///", "/")).toBe("foo");
    expect(trimChar("///", "/")).toBe("");

    const long = `${"/".repeat(50_000)}x`;

    expect(trimEndChar(long, "/")).toBe(long);
    expect(trimChar(long, "/")).toBe("x");
  });

  test("sanitizes and escapes terminal control sequences without collapsing safe spaces", () => {
    const payload =
      "hi \x1b[2J\x1b]8;;https://evil.example\x07click\x1b]8;;\x07\r\n\tline2\x00\x7f\u009b31m";

    expect(sanitizeTerminalText(payload)).toBe("hi click\n\tline2");
    expect(sanitizeTerminalLine(payload)).toBe("hi click line2");
    expect(formatTerminalValue("/tmp/two  spaces")).toBe("/tmp/two  spaces");
    expect(formatTerminalValue("\x1b[31mbad\x1b[0m")).toBe("\\x1b[31mbad\\x1b[0m");

    expect(formatTerminalValue("a\tb\rc\nd\x00\x7f\u009b\u2028\u2029")).toBe(
      "a\\tb\\rc\\nd\\x00\\x7f\\x9b\\u2028\\u2029",
    );

    expect(formatTerminalIdentifier("call\tnow")).toBe("call\\tnow");
    expect(formatTerminalIdentifier("call\\tnow")).toBe("call\\\\tnow");
    expect(formatTerminalIdentifier("team a")).not.toBe(formatTerminalIdentifier("team  a"));
  });
});
