import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["test/**/*.test.ts"],
        // the persistent module cache keeps a test file's import.meta.glob results until the file itself changes, so a
        // state fixture added to ../fixtures/state wouldn't run
        fsModuleCache: false,
    },
});
