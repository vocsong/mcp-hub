import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

const loginMigrations = await readD1Migrations("./migrations/login");
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc", environment: "local" },
      miniflare: {
        d1Databases: ["LOGIN_DB"],
        kvNamespaces: ["OAUTH_KV"],
        // Test fixtures mock allowed calls explicitly. Accidental outward fetches
        // from either the Worker or a DO must not reach a live service.
        outboundService: () => new Response(null, { status: 502 }),
        bindings: {
          LOGIN_MIGRATIONS: loginMigrations,
          KEY_ENCRYPTION_KEY: btoa("01234567890123456789012345678901"),
        },
      },
    }),
  ],
  test: { include: ["test/**/*.test.ts"] },
});
