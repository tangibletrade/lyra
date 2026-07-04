/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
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
