import { describe, expect, test } from "bun:test";
import { mapWithConcurrency } from "./concurrency";

describe("mapWithConcurrency", () => {
  test("bounds concurrency, preserves order, and aborts siblings on error or signal", async () => {
    expect(await mapWithConcurrency([], 4, async (x: number) => x)).toEqual([]);

    let [active, peak] = [0, 0];
    const [both, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];

    const ok = mapWithConcurrency([1, 2, 3, 4], 2, async (n) => {
      peak = Math.max(peak, ++active);

      if (active === 2) both.resolve();

      if (n <= 2) await Promise.all([both.promise, go.promise]);

      active -= 1;

      return n * 10;
    });

    await both.promise;

    expect(peak).toBe(2);

    go.resolve();

    expect(await ok).toEqual([10, 20, 30, 40]);

    const started: number[] = [];
    const [sibUp, sibGo] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let aborted = false;

    const fail = mapWithConcurrency([1, 2, 3], 2, async (n, _i, sig) => {
      started.push(n);

      if (n === 1) {
        await sibUp.promise;

        throw new Error("boom");
      }

      sibUp.resolve();

      await sibGo.promise;

      aborted = sig.aborted;

      return n;
    }).catch((e: unknown) => e);

    await sibUp.promise;

    sibGo.resolve();

    expect(((await fail) as Error).message).toBe("boom");

    expect([aborted, started]).toEqual([true, [1, 2]]);

    const ctrl = new AbortController();

    ctrl.abort(new Error("cancelled"));

    const pre = await mapWithConcurrency([1], 1, async (x) => x, ctrl.signal).catch(
      (e: unknown) => e,
    );

    expect((pre as Error).message).toBe("cancelled");
  });
});
