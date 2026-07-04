/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Compile workspace TS packages directly (no prebuild step).
  transpilePackages: ["@lyra/timeline", "@lyra/compositions"],
};

export default nextConfig;
