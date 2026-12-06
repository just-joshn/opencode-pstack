import { defineConfig } from "vite";
import { gui } from "@opencode/plugin/gui/vite";

export default defineConfig({
  plugins: gui({ entry: "gui.ts", outFile: "bundle/gui-experimental.cjs" }),
});
