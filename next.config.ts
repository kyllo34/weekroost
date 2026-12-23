import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // M6a-2b: bound the landing page's CDN cache lifetime. Under
  // cacheComponents a fully static route ships s-maxage=31536000 and
  // `export const revalidate` is a build error, so use the headers()
  // config — Next applies it before rendering and sendRenderResult only
  // sets Cache-Control when unset, so this wins over the year-long
  // default (see next/dist/server/send-payload.js). Cloudflare now
  // revalidates / at most hourly instead of serving stale for hours
  // after each redeploy.
  async headers() {
    return [
      {
        source: "/",
        headers: [{ key: "Cache-Control", value: "s-maxage=3600" }],
      },
    ];
  },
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
