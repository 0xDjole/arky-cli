import { defineConfig } from "tsup";

export default defineConfig({
  entry: { arky: "src/arky.ts" },
  format: ["esm"],
  target: "node22",
  platform: "node",
  banner: { js: "#!/usr/bin/env node" },
  clean: true,
  splitting: false,
  outDir: "dist",
});
