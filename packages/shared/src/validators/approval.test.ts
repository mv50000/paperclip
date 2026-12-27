import { describe, expect, it } from "vitest";
import {
  APPROVAL_PAYLOAD_MAX_DEPTH,
  APPROVAL_PAYLOAD_MAX_LENGTH,
  addApprovalCommentSchema,
  createApprovalSchema,
  requestApprovalRevisionSchema,
  resolveApprovalSchema,
  resubmitApprovalSchema,
} from "./approval.js";

describe("approval validators", () => {
  it("passes real line breaks through unchanged", () => {
    expect(addApprovalCommentSchema.parse({ body: "Looks good\n\nApproved." }).body)
      .toBe("Looks good\n\nApproved.");
    expect(resolveApprovalSchema.parse({ decisionNote: "Decision\n\nApproved." }).decisionNote)
      .toBe("Decision\n\nApproved.");
  });

  it("accepts null and omitted optional decision notes", () => {
    expect(resolveApprovalSchema.parse({ decisionNote: null }).decisionNote).toBeNull();
    expect(resolveApprovalSchema.parse({}).decisionNote).toBeUndefined();
    expect(requestApprovalRevisionSchema.parse({ decisionNote: null }).decisionNote).toBeNull();
    expect(requestApprovalRevisionSchema.parse({}).decisionNote).toBeUndefined();
  });

  it("normalizes escaped line breaks in approval comments and decision notes", () => {
    expect(addApprovalCommentSchema.parse({ body: "Looks good\\n\\nApproved." }).body)
      .toBe("Looks good\n\nApproved.");
    expect(resolveApprovalSchema.parse({ decisionNote: "Decision\\n\\nApproved." }).decisionNote)
      .toBe("Decision\n\nApproved.");
    expect(requestApprovalRevisionSchema.parse({ decisionNote: "Decision\\r\\nRevise." }).decisionNote)
      .toBe("Decision\nRevise.");
  });

  // RK9 Custom (RK9-1297)
  describe("payload limits", () => {
    const nested = (levels: number) => {
      let value: Record<string, unknown> = {};
      for (let i = 1; i < levels; i += 1) value = { a: value };
      return value;
    };
    const accepts = (payload: unknown) =>
      createApprovalSchema.safeParse({ type: "request_board_approval", payload }).success &&
      resubmitApprovalSchema.safeParse({ payload }).success;
    const refuses = (payload: unknown) =>
      !createApprovalSchema.safeParse({ type: "request_board_approval", payload }).success &&
      !resubmitApprovalSchema.safeParse({ payload }).success;

    it("accepts the maximum depth and refuses one level more", () => {
      expect(accepts(nested(APPROVAL_PAYLOAD_MAX_DEPTH))).toBe(true);
      expect(refuses(nested(APPROVAL_PAYLOAD_MAX_DEPTH + 1))).toBe(true);
    });

    it("refuses a payload deeper than the call stack without throwing", () => {
      expect(refuses(nested(200_000))).toBe(true);
    });

    it("refuses an oversized payload", () => {
      expect(accepts({ title: "x".repeat(APPROVAL_PAYLOAD_MAX_LENGTH - 100) })).toBe(true);
      expect(refuses({ title: "x".repeat(APPROVAL_PAYLOAD_MAX_LENGTH) })).toBe(true);
    });

    it("refuses text that the database cannot store", () => {
      for (const text of ["a\u0000b", "a\ud800b"]) {
        expect(refuses({ args: [text] })).toBe(true);
        expect(refuses({ a: { [text]: 1 } })).toBe(true);
      }
      expect(accepts({ args: ["\u{1F600} ok\n"] })).toBe(true);
    });

    it("refuses a nested __proto__ key", () => {
      expect(refuses(JSON.parse('{"adapterConfig":{"__proto__":{"command":"/bin/sh"}}}'))).toBe(true);
    });
  });
});
