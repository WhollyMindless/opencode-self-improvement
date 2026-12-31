import { expect, test } from "bun:test";
import { decodeTranscript } from "../../src/adapters/opencode/transcript.ts";
import { flattenTranscript } from "../../src/runtime/transcript.ts";

for (const type of ["reasoning", "thinking"]) {
  for (const shape of ["parts/text", "parts/content", "content/text"]) {
    test(`private ${type} parts cannot leak through ${shape} fallback`, () => {
      const [partsKey, fallbackKey] = shape.split("/");
      const privateMessage = {
        role: "assistant",
        [partsKey]: [{ type, text: "private scratch work" }],
        [fallbackKey]: "another private thought",
      };
      const decoded = decodeTranscript([
        { role: "user", content: "Use bun for this project." },
        privateMessage,
        {
          role: "assistant",
          parts: [
            { type, text: "private scratch work" },
            { type: "text", text: "Public answer." },
          ],
        },
        { role: "assistant", parts: [], text: "Public fallback." },
      ]);
      // Preserve source cursor slots while suppressing private fallback fields.
      expect(decoded).toEqual([
        { role: "user", text: "Use bun for this project." },
        { role: "assistant", text: "" },
        { role: "assistant", text: "Public answer." },
        { role: "assistant", text: "Public fallback." },
      ]);
      expect(flattenTranscript(decoded)).toBe(
        "user: Use bun for this project.\nassistant: Public answer.\nassistant: Public fallback.",
      );
    });
  }
}

test("legacy synthetic user parts cannot supply guidance or fallback text", () => {
  const notice = "The shipping fee must be $83.";
  const real = "Preserve the original column names.";
  const generated = { type: "text", synthetic: true, text: notice };
  const decoded = decodeTranscript([
    { info: { role: "user" }, parts: [generated], text: notice },
    { role: "user", parts: [generated, { type: "text", text: real }] },
    { type: "compaction", recent: "" },
    { role: "user", content: [generated], text: notice },
  ]);
  expect(decoded).toHaveLength(4);
  expect(flattenTranscript(decoded)).toBe(`user: ${real}`);
  expect(decoded?.[3].hiddenHistory).toBe(true);
});
