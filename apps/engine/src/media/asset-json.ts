import type { AssetMeta } from "../db/repo.js";

/**
 * Contract Asset JSON shape (CONTRACT.md "Asset JSON"):
 * `{id, projectId, kind, filename, status, duration?, width?, height?, fps?,
 *   originalUrl, proxyUrl?, thumbUrl?, waveformUrl?, transcript?, tags?, createdAt}`
 */
export interface AssetJson {
  id: string;
  projectId: string;
  kind: string;
  filename: string;
  status: string;
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasAudio?: boolean;
  originalUrl: string;
  proxyUrl?: string;
  thumbUrl?: string;
  stripUrl?: string;
  waveformUrl?: string;
  transcript?: unknown;
  tags?: string[];
  error?: string;
  createdAt: number;
}

export function toAssetJson(a: AssetMeta): AssetJson {
  return {
    id: a.id,
    projectId: a.projectId,
    kind: a.kind,
    filename: a.filename,
    status: a.status,
    duration: a.duration,
    width: a.width,
    height: a.height,
    fps: a.fps,
    hasAudio: a.hasAudio,
    originalUrl: a.originalUrl,
    proxyUrl: a.proxyUrl,
    thumbUrl: a.thumbUrl,
    stripUrl: a.stripUrl,
    waveformUrl: a.waveformUrl,
    transcript: a.transcript,
    tags: a.tags,
    error: a.error,
    createdAt: a.createdAt,
  };
}
