import type { Project } from "@lyra/timeline";

/**
 * Asset reference passed into the composition via inputProps. Per CONTRACT.md:
 *   AssetRef = {src: string (absolute URL), width?, height?, duration?, kind}
 * The engine builds `src` from `proxyUrl ?? originalUrl` (preview) or
 * `originalUrl` (export). The composition is agnostic to which.
 */
export interface AssetRef {
  src: string;
  width?: number;
  height?: number;
  duration?: number;
  kind: "video" | "audio" | "image";
}

export interface TimelineCompositionProps {
  project: Project;
  assets: Record<string, AssetRef>;
}
