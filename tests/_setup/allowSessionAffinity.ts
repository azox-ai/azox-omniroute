import type { TestContext } from "node:test";

// Opt into upstream affinity behavior for the fixtures exercising it.
export function allowSessionAffinity(t: TestContext): void {
  const previous = process.env.OMNIROUTE_ALLOW_SESSION_AFFINITY;
  process.env.OMNIROUTE_ALLOW_SESSION_AFFINITY = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.OMNIROUTE_ALLOW_SESSION_AFFINITY;
    else process.env.OMNIROUTE_ALLOW_SESSION_AFFINITY = previous;
  });
}
