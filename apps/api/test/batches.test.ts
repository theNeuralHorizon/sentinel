import { describe, expect, test } from "bun:test";
import { inBatches } from "../src/services/batches";

describe("inBatches", () => {
  test("keeps every row once and in order", () => {
    expect(inBatches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(inBatches([1, 2], 2)).toEqual([[1, 2]]);
  });

  test("has no batch when there are no rows, so nothing empty is inserted", () => {
    expect(inBatches([], 2)).toEqual([]);
  });
});
