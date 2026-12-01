import { describe, expect, it } from "vitest";

import {
  ONBOARDING_STORAGE_KEY,
  readOnboardingDismissed,
  storeOnboardingDismissed,
} from "../src/ui/onboarding";
import { relativeBarPercent } from "../src/ui/panelScale";

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  } as Storage;
}

const throwingStorage = {
  getItem: () => {
    throw new Error("storage disabled");
  },
  setItem: () => {
    throw new Error("storage disabled");
  },
} as unknown as Storage;

describe("related-topic bar scaling", () => {
  it("gives the strongest neighbour a full bar", () => {
    expect(relativeBarPercent(0.11, 0.11)).toBe(100);
  });

  it("scales weaker neighbours against the strongest, not against 1", () => {
    expect(relativeBarPercent(0.055, 0.11)).toBe(50);
    expect(relativeBarPercent(0.07, 0.14)).toBe(50);
  });

  it("keeps a visible sliver for tiny weights and returns 0 for invalid input", () => {
    expect(relativeBarPercent(0.0001, 1)).toBe(4);
    expect(relativeBarPercent(0, 0.2)).toBe(0);
    expect(relativeBarPercent(-0.1, 0.2)).toBe(0);
    expect(relativeBarPercent(0.1, 0)).toBe(0);
    expect(relativeBarPercent(Number.NaN, 0.2)).toBe(0);
  });

  it("never exceeds 100%", () => {
    expect(relativeBarPercent(0.4, 0.2)).toBe(100);
  });
});

describe("onboarding dismissal storage helper", () => {
  it("is not dismissed on a first visit", () => {
    expect(readOnboardingDismissed(memoryStorage())).toBe(false);
    expect(readOnboardingDismissed(null)).toBe(false);
  });

  it("persists a dismissal under a stable key and reads it back", () => {
    const storage = memoryStorage();
    storeOnboardingDismissed(storage);
    expect(storage.getItem(ONBOARDING_STORAGE_KEY)).toBe("dismissed");
    expect(readOnboardingDismissed(storage)).toBe(true);
  });

  it("never throws when storage is unavailable", () => {
    expect(() => storeOnboardingDismissed(throwingStorage)).not.toThrow();
    expect(readOnboardingDismissed(throwingStorage)).toBe(false);
  });
});
