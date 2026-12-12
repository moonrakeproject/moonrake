// @ts-check

import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";

// https://astro.build/config
export default defineConfig({
  site: "https://moonrake.io",
  prefetch: true,
  vite: {
    plugins: [
      tailwindcss(),
      {
        name: "dev-docs-redirect",
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url === "/docs" || req.url?.startsWith("/docs/")) {
              res.statusCode = 302;
              res.setHeader("Location", `http://localhost:4332${req.url}`);
              res.end();
              return;
            }
            next();
          });
        },
      },
    ],
  },
});
