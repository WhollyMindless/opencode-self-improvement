import { tsImport } from "tsx/esm/api";

// dsh loads JavaScript plugins; keep TypeScript loading scoped to this adapter.
const adapter = await tsImport("./index.ts", import.meta.url);
export const { name, inject, apply, EXPECTED_API_VERSION } = adapter;
