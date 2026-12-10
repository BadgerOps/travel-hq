import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/server/architecture.test.ts", "tests/arch/labelInName.test.ts"],
    environment: "node",
  },
});
