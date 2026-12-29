import { expect, test } from "bun:test";
import { userSpecified } from "../../src/capture/spec-source.ts";

test("the user names the subject and value in the same assertion", () => {
  expect(
    userSpecified("TAX_RATE", "0.0825", "The tax rate is 8.25 percent."),
  ).toBe(true);
  expect(
    userSpecified("TAX_RATE", "0.0825", "Please set TAX_RATE to 8.25%."),
  ).toBe(true);
  expect(userSpecified("LABEL", "47", "Set LABEL to 47.")).toBe(true);
  expect(userSpecified("LABEL", "47", "LABEL=47")).toBe(true);
  expect(userSpecified("LABEL", "47", "LABEL is 47, which is wrong.")).toBe(
    false,
  );
  expect(
    userSpecified("LABEL", "47", "Can you fix it? LABEL has to be 47."),
  ).toBe(true);
  expect(userSpecified("LABEL", "47", "LABEL is 47, not 83.")).toBe(true);
  expect(
    userSpecified("TAX_RATE", "0.0825", "Set the tax rate to 8.25%."),
  ).toBe(true);
  expect(
    userSpecified("TAX_RATE", "0.0825", "The staging tax rate is 8.25%."),
  ).toBe(false);
  expect(userSpecified("VERSION", "1.1", "VERSION is 1.10.")).toBe(false);
  expect(userSpecified("TAX_RATE", "0.08", "The old tax rate is 0.08.")).toBe(
    false,
  );
  expect(userSpecified("LABEL", "47", "LABEL is 47, but should be 83.")).toBe(
    false,
  );
  expect(userSpecified("LABEL", "47", "LABEL is 47. LABEL must be 83.")).toBe(
    false,
  );
  expect(userSpecified("LABEL", "47", "LABEL is 47?")).toBe(false);
  expect(userSpecified("LABEL", "47", "LABEL is not 47.")).toBe(false);
  expect(userSpecified("LABEL", "47", "OTHER_LABEL is 47.")).toBe(false);
  expect(userSpecified("LABEL", "47", "LABEL is 83. The count is 47.")).toBe(
    false,
  );
  expect(userSpecified("LABEL", "47", "LABEL is\n47")).toBe(false);
  expect(
    userSpecified("LABEL", "9007199254740993", "LABEL is 9007199254740992."),
  ).toBe(false);
});
