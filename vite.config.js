import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { projectsApi } from "./server/projectsApi.js";
import { claudeBridge } from "./server/claudeBridge.js";

export default defineConfig({
  plugins: [react(), claudeBridge(), projectsApi()],
  define: { "process.env.IS_PREACT": JSON.stringify("false") },
});
