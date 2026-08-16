/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  /*
   * Build output directory, overridable so a production build can run while the
   * dev server is up. They otherwise share `.next`, and the dev server keeps
   * `.next/trace` open — which makes `next build` die with
   * "EPERM: operation not permitted, open .next\trace" on Windows. That failure
   * is intermittent (it depends on when dev last touched the file), so the
   * verify gate would fail seemingly at random while nothing was wrong with the
   * code. scripts/verify.mjs sets this to keep the two apart.
   */
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // Compile workspace TS packages directly (no prebuild step).
  transpilePackages: ["@lyra/timeline", "@lyra/compositions"],
  webpack: (config) => {
    // The workspace packages use explicit `.js` extensions in relative imports
    // (NodeNext/ESM style) but the actual source files are `.ts`/`.tsx`. Teach
    // webpack to resolve `./foo.js` → `./foo.ts` / `./foo.tsx`.
    config.resolve.extensionAlias = {
      ...(config.resolve.extensionAlias ?? {}),
      ".js": [".ts", ".tsx", ".js", ".jsx"],
    };
    return config;
  },
};

export default nextConfig;
