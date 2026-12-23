import { defineConfig } from "vitest/config";

export default defineConfig({
  // The OAuth library imports `cloudflare:workers` too, so the alias has to reach it.
  test: { server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } }, include: ["test/*.test.ts"], alias: { "cloudflare:workers": new URL("test/fake-workers.ts", import.meta.url).pathname } },
});
