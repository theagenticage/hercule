import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { zai } from "./index";
import { parseQuotaBody } from "./quota";

describe("the Z.ai provider", () => {
  it("registers the quota parser for the API key kind", () => {
    const registered: Array<unknown> = [];
    Effect.runSync(
      Effect.orDie(
        zai.register({
          providers: {
            register: (_definition, options) =>
              Effect.sync(() => {
                registered.push(options?.parseUsageBody);
              }),
          },
        }),
      ),
    );

    expect(registered).toEqual([{ "api-key": parseQuotaBody }]);
  });
});
