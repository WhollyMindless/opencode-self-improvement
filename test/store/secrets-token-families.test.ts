// Contract: well-known token families are scrubbed when they appear on their own,
// with no credential-named assignment beside them, and ordinary text that only
// mentions a prefix is left alone. Samples are assembled from parts so that no
// complete token literal appears in this file.
import { expect, test } from "bun:test";
import { REDACTED_SECRET, redactSecrets } from "../../src/store/secrets.ts";

const BODY = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", BODY].join(
  ".",
);

const FAMILIES: Array<[string, string]> = [
  ["GitHub user", `ghu_${BODY}`],
  ["GitHub app", `ghs_${BODY}`],
  ["GitHub refresh", `ghr_${BODY}`],
  ["GitLab", `glpat-${BODY.slice(0, 20)}`],
  ["npm", `npm_${BODY}`],
  ["Stripe live", ["sk", "live", BODY.slice(0, 24)].join("_")],
  ["Stripe restricted", ["rk", "test", BODY.slice(0, 24)].join("_")],
  ["Slack legacy", `xoxa-${BODY}`],
  ["Slack app", `xapp-1-${BODY}`],
  ["AWS temporary", `ASIA${"ABCDEFGHIJ234567"}`],
  ["JWT", JWT],
];

for (const [name, token] of FAMILIES)
  test(`${name} token is redacted in prose`, () => {
    expect(redactSecrets(`deploy used ${token} in staging`)).toBe(
      `deploy used ${REDACTED_SECRET} in staging`,
    );
  });

test("an app token that carries a JWT leaves no part behind", () => {
  expect(redactSecrets(`token ghs_123456_${JWT} end`)).not.toContain(BODY);
});

test.each([
  "npm_config_registry_and_other_settings_here",
  "set npm_package_name first",
  "sk_test_mode is on",
  "GitLab tokens start with glpat-",
  "ghs_ and ghu_ are prefixes",
  "a JWT starts with eyJ",
  "AsiaPacificRegionConfiguration",
  "commit 3f2a9c1b7e5d4a6f8b0c1d2e3f4a5b6c7d8e9f0a",
])("ordinary text is unchanged: %s", (text) => {
  expect(redactSecrets(text)).toBe(text);
});
