import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import {
  CredentialVariable,
  HarnessAccount,
  HarnessHome,
  MAX_SECRET_VALUE_LENGTH,
  ModelArgument,
  ProviderAccountId,
} from "./primitives";

const isAccepted = (schema: Schema.Decoder<unknown>, input: unknown) =>
  Effect.runSyncExit(Schema.decodeUnknownEffect(schema)(input))._tag === "Success";

const ACCOUNT_ID = "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c73";

describe("a Provider Account id", () => {
  it("accepts path-safe identifier words and refuses empty, overlong, or traversal strings", () => {
    expect(isAccepted(ProviderAccountId, ACCOUNT_ID)).toBe(true);
    expect(isAccepted(ProviderAccountId, "acct_1-b")).toBe(true);
    for (const id of ["", "..", "../x", "a/b", "a b", "a.b", "a".repeat(65)]) {
      expect(isAccepted(ProviderAccountId, id), id).toBe(false);
    }
  });
});

describe("a Harness Home", () => {
  it("accepts legacy and derived homes up to segment limits, and refuses oversized segments or 'homes'", () => {
    expect(isAccepted(HarnessHome, `providers/${ACCOUNT_ID}`)).toBe(true);
    expect(isAccepted(HarnessHome, `providers/homes/${ACCOUNT_ID}/claude-code/claude-code`)).toBe(
      true,
    );
    expect(isAccepted(HarnessHome, `providers/homes/${ACCOUNT_ID}/my.plugin_1/h-2`)).toBe(true);

    const long = "a".repeat(65);
    const fits = "a".repeat(64);
    expect(isAccepted(HarnessHome, `providers/${long}`)).toBe(false);
    expect(isAccepted(HarnessHome, `providers/${fits}`)).toBe(true);
    expect(isAccepted(HarnessHome, `providers/homes/${long}/pi/pi`)).toBe(false);
    expect(isAccepted(HarnessHome, `providers/homes/${ACCOUNT_ID}/${long}/pi`)).toBe(false);
    expect(isAccepted(HarnessHome, `providers/homes/${ACCOUNT_ID}/pi/${long}`)).toBe(false);
    expect(isAccepted(HarnessHome, `providers/homes/${fits}/${fits}/${fits}`)).toBe(true);

    for (const name of ["homes", "Homes", "HOMES", "hOmEs"]) {
      expect(isAccepted(HarnessHome, `providers/${name}`), name).toBe(false);
    }
    expect(isAccepted(HarnessHome, "providers/homes2")).toBe(true);
  });

  it("refuses traversal, absolute, backslash, or malformed shapes", () => {
    for (const home of [
      "providers/..",
      "providers/../x",
      "providers/../../etc",
      `providers/${ACCOUNT_ID}/..`,
      `providers/homes/${ACCOUNT_ID}/../pi`,
      `providers/homes/${ACCOUNT_ID}/pi/..`,
      `providers/homes/${ACCOUNT_ID}/./pi`,
      `providers/homes/../claude-code/claude-code`,
      `providers/homes/${ACCOUNT_ID}/.hidden/pi`,
      `providers/homes/${ACCOUNT_ID}/pi/.hidden`,
      `/providers/${ACCOUNT_ID}`,
      `/etc/passwd`,
      `C:/providers/${ACCOUNT_ID}`,
      `providers\\${ACCOUNT_ID}`,
      `providers/homes\\${ACCOUNT_ID}/pi/pi`,
      "",
      "providers",
      "providers/",
      `providers/${ACCOUNT_ID}/`,
      `providers/${ACCOUNT_ID}/pi`,
      `providers/${ACCOUNT_ID}/pi/pi`,
      `providers/homes`,
      `providers/homes/${ACCOUNT_ID}`,
      `providers/homes/${ACCOUNT_ID}/pi`,
      `providers/homes/${ACCOUNT_ID}/pi/`,
      `providers/homes/${ACCOUNT_ID}//pi`,
      `providers/homes//pi/pi`,
      `providers/homes/${ACCOUNT_ID}/pi/pi/extra`,
      `providers/homes/${ACCOUNT_ID}/pi/pi/`,
      `provider/${ACCOUNT_ID}`,
      `Providers/${ACCOUNT_ID}`,
      `./providers/${ACCOUNT_ID}`,
      `x/providers/${ACCOUNT_ID}`,
      `providers/${ACCOUNT_ID}\n`,
      `providers/${ACCOUNT_ID} `,
      `providers/${"a".repeat(300)}`,
    ]) {
      expect(isAccepted(HarnessHome, home), JSON.stringify(home)).toBe(false);
    }
  });
});

describe("a Harness Account", () => {
  const account = {
    providerAccountId: ACCOUNT_ID,
    harnessHome: `providers/homes/${ACCOUNT_ID}/pi/pi`,
    modelArgument: "zai/{model}",
    credentialVariables: ["ZAI_API_KEY"],
  };

  it("accepts an account without a credential, and one with it", () => {
    expect(isAccepted(HarnessAccount, account)).toBe(true);
    expect(
      isAccepted(HarnessAccount, {
        ...account,
        credential: { variable: "ZAI_API_KEY", value: "sk-test" },
      }),
    ).toBe(true);
  });

  it("refuses a home that belongs to another account, in both shapes", () => {
    const other = "0199c3f4-1f2a-7c31-9f0e-aaaaaaaaaaaa";
    expect(isAccepted(HarnessAccount, { ...account, harnessHome: `providers/${other}` })).toBe(
      false,
    );
    expect(
      isAccepted(HarnessAccount, { ...account, harnessHome: `providers/homes/${other}/pi/pi` }),
    ).toBe(false);
    expect(isAccepted(HarnessAccount, { ...account, harnessHome: `providers/${ACCOUNT_ID}` })).toBe(
      true,
    );
  });

  it("refuses a model argument that does not have exactly one model placeholder", () => {
    for (const modelArgument of [
      "zai/model",
      "",
      "{model}{model}",
      "{model}/{model}",
      "a/{model}}",
    ]) {
      expect(isAccepted(HarnessAccount, { ...account, modelArgument }), modelArgument).toBe(false);
    }
    expect(isAccepted(HarnessAccount, { ...account, modelArgument: "{model}" })).toBe(true);
  });

  it("refuses a credential variable that is not an upper-case environment variable name", () => {
    const withVariable = (variable: string) => ({
      ...account,
      credentialVariables: [variable],
      credential: { variable, value: "sk-test" },
    });
    for (const variable of ["", "zai_api_key", "1KEY", "A-B", "A B", "A=B", "PATH\n"]) {
      expect(isAccepted(HarnessAccount, withVariable(variable)), variable).toBe(false);
    }
    expect(isAccepted(HarnessAccount, withVariable("ANTHROPIC_API_KEY"))).toBe(true);
  });

  it("refuses a credential variable the harness process depends on", () => {
    const withVariable = (variable: string) => ({
      ...account,
      credentialVariables: [variable],
      credential: { variable, value: "sk-test" },
    });
    for (const variable of [
      "PATH",
      "HOME",
      "SHELL",
      "USER",
      "TMPDIR",
      "NODE_OPTIONS",
      "GH_TOKEN",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "HERCULE_HOME",
      "GIT_SSH_COMMAND",
      "CLAUDE_CONFIG_DIR",
      "CODEX_HOME",
      "PI_CODING_AGENT_DIR",
    ]) {
      expect(isAccepted(HarnessAccount, withVariable(variable)), variable).toBe(false);
      expect(isAccepted(CredentialVariable, variable), variable).toBe(false);
    }
    expect(isAccepted(HarnessAccount, withVariable("PATHS"))).toBe(true);
    expect(isAccepted(HarnessAccount, withVariable("USERNAME_KEY"))).toBe(true);
  });

  it("validates credential presence, membership, duplicates, cap, and secret value length", () => {
    expect(
      isAccepted(HarnessAccount, { ...account, credential: { variable: "ZAI_API_KEY" } }),
    ).toBe(false);

    const credential = { variable: "ZAI_API_KEY", value: "sk-test" };
    expect(isAccepted(HarnessAccount, { ...account, credential })).toBe(true);
    expect(
      isAccepted(HarnessAccount, {
        ...account,
        credentialVariables: ["ANTHROPIC_API_KEY"],
        credential,
      }),
    ).toBe(false);
    expect(isAccepted(HarnessAccount, { ...account, credentialVariables: [], credential })).toBe(
      false,
    );

    expect(
      isAccepted(HarnessAccount, {
        ...account,
        credentialVariables: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
      }),
    ).toBe(true);
    expect(isAccepted(HarnessAccount, { ...account, credentialVariables: [] })).toBe(true);

    expect(
      isAccepted(HarnessAccount, {
        ...account,
        credentialVariables: ["ZAI_API_KEY", "ZAI_API_KEY"],
      }),
    ).toBe(false);
    expect(isAccepted(HarnessAccount, { ...account, credentialVariables: ["PATH"] })).toBe(false);
    const many = (count: number) =>
      Array.from({ length: count }, (_, index) => `KEY_${String(index)}`);
    expect(isAccepted(HarnessAccount, { ...account, credentialVariables: many(64) })).toBe(true);
    expect(isAccepted(HarnessAccount, { ...account, credentialVariables: many(65) })).toBe(false);

    const withValue = (value: string) => ({
      ...account,
      credential: { variable: "ZAI_API_KEY", value },
    });
    expect(isAccepted(HarnessAccount, withValue("k".repeat(MAX_SECRET_VALUE_LENGTH)))).toBe(true);
    expect(isAccepted(HarnessAccount, withValue("k".repeat(MAX_SECRET_VALUE_LENGTH + 1)))).toBe(
      false,
    );
    expect(isAccepted(HarnessAccount, withValue("k".repeat(513)))).toBe(true);
    expect(
      isAccepted(HarnessAccount, {
        ...account,
        credentialVariables: ["KEY"],
        credential: { variable: "KEY", value: "" },
      }),
    ).toBe(false);
  });
});

describe("the schemas a plugin shares with the wire", () => {
  const account = {
    providerAccountId: ACCOUNT_ID,
    harnessHome: `providers/homes/${ACCOUNT_ID}/pi/pi`,
    modelArgument: "zai/{model}",
    credentialVariables: [],
  };

  it("accepts and refuses the same model arguments as a HarnessAccount", () => {
    for (const modelArgument of [
      "{model}",
      "zai/{model}",
      "{model}/{model}",
      "x",
      "a".repeat(129),
    ]) {
      expect(isAccepted(ModelArgument, modelArgument), modelArgument).toBe(
        isAccepted(HarnessAccount, { ...account, modelArgument }),
      );
    }
  });

  it("accepts and refuses the same credential variables as a HarnessCredential", () => {
    for (const variable of ["ZAI_API_KEY", "zai", "", "A".repeat(129)]) {
      expect(isAccepted(CredentialVariable, variable), variable).toBe(
        isAccepted(HarnessAccount, {
          ...account,
          credentialVariables: [variable],
          credential: { variable, value: "k" },
        }),
      );
    }
  });
});
