import { describe, expect, it } from "vitest";
import { paceRange } from "../../src/commands/sync.js";

describe("ALLMAN_SYNC_PACE_MS", () => {
  it("reads a range or a single value", () => {
    expect(paceRange("2000-6000")).toEqual([2000, 6000]);
    expect(paceRange("1500")).toEqual([1500, 1500]);
  });

  it("means no pause when unset or malformed", () => {
    expect(paceRange(undefined)).toBeNull();
    expect(paceRange("")).toBeNull();
    expect(paceRange("6000-2000")).toBeNull();
    expect(paceRange("fast")).toBeNull();
    expect(paceRange("0")).toBeNull();
  });
});
