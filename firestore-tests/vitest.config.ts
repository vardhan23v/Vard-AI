import { defineConfig } from "vitest/config";

// Rules tests talk to the Firestore emulator; run them through `bun run test`.
export default defineConfig({
  test: {
    environment: "node",
    include: ["*.test.ts"],
    testTimeout: 20000,
    hookTimeout: 60000,
    fileParallelism: false,
  },
});
