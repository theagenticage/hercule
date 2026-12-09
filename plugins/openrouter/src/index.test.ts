import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import type { ProviderRegistrationOptions } from "@hercule/plugin-host";
import { openrouter } from "./index";
import { parseKeyBody } from "./key";
import { parseModelsBody } from "./models";

describe("the OpenRouter provider", () => {
  it("registers the key parser for the API key kind and the model list parser for the catalog", () => {
    const options: Array<ProviderRegistrationOptions | undefined> = [];
    Effect.runSync(
      Effect.orDie(
        openrouter.register({
          providers: {
            register: (_definition, opts) =>
              Effect.sync(() => {
                options.push(opts);
              }),
          },
        }),
      ),
    );

    expect(options).toEqual([
      {
        parseUsageBody: { "api-key": parseKeyBody },
        parseCatalogBody: parseModelsBody,
      },
    ]);
  });
});
