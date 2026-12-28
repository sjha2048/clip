import { describe, expect, test } from "bun:test";
import { taskIdToOpenCodeSessionId, taskIdToUuid } from "../src/identity.ts";

describe("harness session IDs", () => {
  test("taskIdToUuid produces deterministic lowercase v4-shaped UUID", () => {
    expect(taskIdToUuid("task-abc123")).toBe(taskIdToUuid("task-abc123"));
    expect(taskIdToUuid("task-abc123")).not.toBe(taskIdToUuid("task-xyz999"));
    expect(taskIdToUuid("task-abc123")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  test("taskIdToOpenCodeSessionId produces deterministic ses_-prefixed ID", () => {
    expect(taskIdToOpenCodeSessionId("task-abc123")).toBe(taskIdToOpenCodeSessionId("task-abc123"));
    expect(taskIdToOpenCodeSessionId("task-abc123")).not.toBe(taskIdToOpenCodeSessionId("task-xyz999"));
    expect(taskIdToOpenCodeSessionId("task-abc123")).toMatch(/^ses_[0-9a-f]{24}$/);
  });
});
