import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // M6a-1: production image support — the Dockerfile ships ONLY this
  // standalone bundle (server.js + traced server chunks) plus what the
  // Temporal worker needs at runtime (see Dockerfile header). Nothing else
  // about the app changes: same build, same routes.
  output: "standalone",
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
