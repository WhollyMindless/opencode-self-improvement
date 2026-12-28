// Check output here. The local `bun run bench:redaction` growth check
// compares equal amounts of work at two sizes for unmatched BEGIN lines.
import { expect, test } from "bun:test";
import { REDACTED_SECRET, redactSecrets } from "../../src/store/secrets.ts";

// The pre- implementation, kept here as the equivalence oracle.
const OLD_BLOCK =
  /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z0-9]+)* PRIVATE KEY-----/g;
function oldRedact(text: string): string {
  return text.replace(OLD_BLOCK, REDACTED_SECRET);
}

const KEY = "TUlJRVp4SUJBQUtDQVFFQWZha2UtYm9keS1saW5l";

const CASES: Array<[string, string]> = [
  [
    "plain pair",
    `a\n-----BEGIN PRIVATE KEY-----\n${KEY}\n-----END PRIVATE KEY-----\nb`,
  ],
  [
    "labeled pair",
    `-----BEGIN RSA PRIVATE KEY-----\n${KEY}\n-----END RSA PRIVATE KEY-----`,
  ],
  [
    "multi-label pair",
    `-----BEGIN RSA EC PRIVATE KEY-----\nx\n-----END RSA EC PRIVATE KEY-----`,
  ],
  ["adjacent pair", "-----BEGIN PRIVATE KEY----------END PRIVATE KEY-----"],
  [
    "two pairs",
    `-----BEGIN PRIVATE KEY-----\n${KEY}\n-----END PRIVATE KEY-----mid-----BEGIN RSA PRIVATE KEY-----\n${KEY}\n-----END RSA PRIVATE KEY-----`,
  ],
  ["BEGIN without END stays", "-----BEGIN PRIVATE KEY-----\n" + KEY],
  ["END without BEGIN stays", "-----END PRIVATE KEY-----\n" + KEY],
  [
    "BEGIN then END only",
    `-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----`,
  ],
  [
    "two BEGIN one END",
    `-----BEGIN PRIVATE KEY-----\n-----BEGIN RSA PRIVATE KEY-----\n${KEY}\n-----END RSA PRIVATE KEY-----`,
  ],
  [
    "one BEGIN two END",
    `-----BEGIN PRIVATE KEY-----\n${KEY}\n-----END PRIVATE KEY-----\n-----END RSA PRIVATE KEY-----`,
  ],
  [
    "lowercase stays",
    "-----begin private key-----\nx\n-----end private key-----",
  ],
  [
    "truncated marker stays",
    "-----BEGIN PRIVATE KEY----\nx\n-----END PRIVATE KEY-----",
  ],
  [
    "long label run with END",
    `-----BEGIN ${"A ".repeat(200)}PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----`,
  ],
  ["many BEGIN no END (small)", "-----BEGIN PRIVATE KEY-----\n".repeat(200)],
  [
    "many BEGIN then END",
    "-----BEGIN PRIVATE KEY-----\n".repeat(50) + `-----END PRIVATE KEY-----`,
  ],
  [
    "END inside long BEGIN span",
    `-----BEGIN ${"A ".repeat(50)}PRIVATE KEY-----\n-----END PRIVATE KEY-----`,
  ],
  ["no markers", "ordinary tool output with nothing sensitive"],
  ["empty", ""],
];

for (const [name, input] of CASES) {
  test(`PEM redaction matches the old regex: ${name}`, () => {
    expect(redactSecrets(input)).toBe(oldRedact(input));
  });
}

test("PEM pair is redacted, surrounding text survives", () => {
  const out = redactSecrets(
    `head -----BEGIN PRIVATE KEY-----\n${KEY}\n-----END PRIVATE KEY----- tail`,
  );
  expect(out).toBe(`head ${REDACTED_SECRET} tail`);
});

test("100,000 unmatched PEM BEGIN lines survive unchanged", () => {
  const input = "-----BEGIN PRIVATE KEY-----\n".repeat(100_000);
  expect(redactSecrets(input)).toBe(input);
});
