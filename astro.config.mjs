import { defineConfig } from "astro/config";
export default defineConfig({
  // microCMS の写真をビルド時に取り込むための許可
  image: {
    remotePatterns: [{ protocol: "https", hostname: "images.microcms-assets.io" }],
  },
  vite: {
    server: {
      watch: {
        usePolling: true,
      },
    },
  },
});
