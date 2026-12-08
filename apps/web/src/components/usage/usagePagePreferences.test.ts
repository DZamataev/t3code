import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentId } from "@t3tools/contracts";

import {
  hiddenUsageEnvironments,
  readUsagePagePreferences,
  saveUsagePagePreferences,
  usageEnvironmentSelection,
} from "./usagePagePreferences";

let values: Map<string, string>;
let storage: Pick<Storage, "getItem" | "setItem">;

beforeEach(() => {
  values = new Map();
  storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
  vi.stubGlobal("window", { localStorage: storage });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Usage page preferences", () => {
  it("restores a saved environment selection, and every environment once none it names is known", () => {
    const [local, remote, laptop] = ["local", "remote", "laptop"].map((id) =>
      EnvironmentId.make(id),
    );
    const known = [local!, remote!];
    const hidden = hiddenUsageEnvironments(known, new Set([local!]));
    saveUsagePagePreferences({ metric: "limits", windowDays: 30, hiddenEnvironments: hidden });

    const saved = readUsagePagePreferences().hiddenEnvironments;
    expect(usageEnvironmentSelection(known, saved)).toEqual(new Set([local]));
    expect(usageEnvironmentSelection([local!, laptop!], saved)).toBeNull();
    expect(usageEnvironmentSelection(known, undefined)).toBeNull();
    expect(hiddenUsageEnvironments(known, null)).toEqual([]);
  });
});
