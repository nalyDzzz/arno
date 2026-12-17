// SPDX-License-Identifier: GPL-3.0-or-later
/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  // Tests read the design tokens as text (the annotation palette check).
  test: { css: { include: [/tokens\.css/] } },
});
