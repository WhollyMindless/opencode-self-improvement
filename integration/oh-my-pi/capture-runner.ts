// Keep a real SDK session alive while background capture finishes.
import { join } from "node:path";
import { awaitCapture } from "../support/await-capture.ts";
import { openSession } from "./session.ts";

const [cwd, agentDir, baseUrl, extensionPath, prompt] = process.argv.slice(2);
const { session } = await openSession(cwd, agentDir, baseUrl, {
  extensionPath,
});
try {
  await session.prompt(prompt);
  // Represents an interactive session remaining open, not immediate CLI exit.
  await awaitCapture(process.env.OPENCODE_MEMORY_DIR!);
  await Bun.write(
    join(agentDir, "messages.json"),
    JSON.stringify(session.messages),
  );
} finally {
  await session.dispose();
}
