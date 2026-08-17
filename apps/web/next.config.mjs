/** @type {import('next').NextConfig} */
const nextConfig = {
  /*
   * OFF because it breaks Remotion's preview, dev-only but fatally.
   *
   * StrictMode deliberately double-invokes effects in development — mount,
   * unmount, remount — while React reuses the same DOM node. Remotion's media
   * components call createMediaElementSource() in that effect to get gain
   * control, and a browser allows exactly one MediaElementSourceNode per
   * element, ever. The second invocation throws
   *
   *   InvalidStateError: Failed to construct 'MediaElementAudioSourceNode':
   *   HTMLMediaElement already connected previously to a different
   *   MediaElementSourceNode
   *
   * as an unhandled runtime error that takes the whole editor down.
   *
   * It stayed hidden while every clip sat at volume 1, because Remotion only
   * builds the audio graph when it needs to change gain. The moment audio
   * levelling wrote per-clip volumes (1.109, 0.94…) and useFixedAudio, the path
   * turned on and the preview started crashing on load.
   *
   * The cost is losing StrictMode's double-render checks in dev. That is worth
   * paying here: the checks are advisory, an editor that crashes on open is
   * not, and this is the standard remedy for Remotion Player in Next.js.
   */
  reactStrictMode: false,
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
