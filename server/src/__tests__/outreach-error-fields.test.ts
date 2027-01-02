// RK9-1439: what the log keeps of an error, when its message can name a person.
import { describe, expect, it } from "vitest";
import { errorFields } from "../services/outreach/send-report.js";

describe("errorFields", () => {
  it("tells where an error that is not from the database happened, without its message", () => {
    const fields = errorFields(new TypeError("cannot read matti@y.fi"));
    expect(fields).toMatchObject({ errorName: "TypeError", code: undefined });
    expect(fields.frames?.[0]).toMatch(/^at .*outreach-error-fields\.test\.ts:\d+:\d+\)?$/);
    expect(JSON.stringify(fields)).not.toContain("matti");
  });

  it("keeps the code of a failed query, and no line of a message that looks like a frame", () => {
    const cause = { code: "23505", table_name: "t", constraint_name: "c", detail: "matti@y.fi" };
    const fields = errorFields(new Error("Failed query: x\nparams: matti\n    at matti@y.fi:1:2\n", { cause }));
    expect(fields).toMatchObject({ errorName: "Error", code: "23505", table: "t", constraint: "c" });
    expect(fields.frames?.length).toBeGreaterThan(0);
    expect(JSON.stringify(fields)).not.toContain("matti");
  });

  it("keeps the fields of each error of an AggregateError", () => {
    const query = new Error("params: matti@y.fi", { cause: { code: "08006" } });
    const fields = errorFields(new AggregateError([query, new TypeError("matti")], "2 writes failed"));
    expect(fields).toMatchObject({ errorName: "AggregateError", errors: [{ code: "08006" }, { errorName: "TypeError" }] });
    expect(JSON.stringify(fields)).not.toContain("matti");
  });

  it("keeps no frames when it cannot tell them from the message", () => {
    const changed = new Error("first\n    at matti@y.fi:1:2");
    // V8 writes the stack at the first read.
    expect(changed.stack).toContain("first");
    changed.message = "second";
    expect(errorFields(changed).frames).toBeUndefined();
    for (const thrown of [undefined, null, "matti@y.fi", { stack: 1 }]) {
      expect(JSON.stringify(errorFields(thrown))).toBe("{}");
    }
  });
});
