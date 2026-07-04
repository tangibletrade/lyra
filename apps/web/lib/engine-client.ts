import type { Project } from "@lyra/timeline";
import { ENGINE_URL } from "./config";

/**
 * REST client for the Lyra engine. All mutations flow through `postOp` /
 * `postOpsBatch` (the single mutation entry points per CONTRACT.md). Errors
 * surface as `EngineError` so callers can toast/degrade.
 */

export interface ProjectSummary {
  id: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  updatedAt: string | number;
}

/** Asset JSON as returned by the engine (extends timeline Asset). */
export interface EngineAsset {
  id: string;
  projectId?: string;
  kind: "video" | "audio" | "image";
  filename: string;
  status: "processing" | "ready";
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasAudio?: boolean;
  originalUrl?: string;
  proxyUrl?: string;
  thumbUrl?: string;
  /** 10 frames tiled horizontally (videos). */
  stripUrl?: string;
  waveformUrl?: string;
  transcript?: unknown;
  tags?: string[];
  createdAt?: string | number;
}

export interface ProjectResponse {
  project: Project;
  version: number;
  assets: EngineAsset[];
}

export interface OpResponse {
  project: Project;
  version: number;
}

export class EngineError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "EngineError";
    this.status = status;
    this.code = code;
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${ENGINE_URL}${path}`, {
      ...init,
      headers: {
        ...(init?.body && !(init.body instanceof FormData)
          ? { "content-type": "application/json" }
          : {}),
        ...init?.headers,
      },
    });
  } catch (e) {
    throw new EngineError(0, `Cannot reach engine at ${ENGINE_URL}`);
  }
  if (!res.ok) {
    let code: string | undefined;
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.error) {
        code = body.error.code;
        message = body.error.message ?? message;
      }
    } catch {
      /* non-json error body */
    }
    throw new EngineError(res.status, message, code);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const engine = {
  health: () => req<{ ok: boolean }>("/health"),

  listProjects: () => req<ProjectSummary[]>("/api/projects"),

  createProject: (body: {
    name?: string;
    width?: number;
    height?: number;
    fps?: number;
  }) =>
    req<{ project: Project }>("/api/projects", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  getProject: (id: string) =>
    req<ProjectResponse>(`/api/projects/${encodeURIComponent(id)}`),

  deleteProject: (id: string) =>
    req<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  renameProject: (id: string, name: string) =>
    req<OpResponse>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),

  duplicateProject: (id: string) =>
    req<{ project: Project }>(
      `/api/projects/${encodeURIComponent(id)}/duplicate`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  undo: (id: string) =>
    req<OpResponse>(`/api/projects/${encodeURIComponent(id)}/undo`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  redo: (id: string) =>
    req<OpResponse>(`/api/projects/${encodeURIComponent(id)}/redo`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  postOp: (id: string, op: string, args: Record<string, unknown>) =>
    req<OpResponse>(`/api/projects/${encodeURIComponent(id)}/ops`, {
      method: "POST",
      body: JSON.stringify({ op, args }),
    }),

  postOpsBatch: (id: string, ops: Array<{ op: string; args: Record<string, unknown> }>) =>
    req<OpResponse>(`/api/projects/${encodeURIComponent(id)}/ops/batch`, {
      method: "POST",
      body: JSON.stringify({ ops }),
    }),

  getAssets: (id: string) =>
    req<EngineAsset[]>(`/api/projects/${encodeURIComponent(id)}/assets`),

  uploadAssets: (id: string, files: File[]) => {
    const form = new FormData();
    for (const f of files) form.append("file", f);
    return req<EngineAsset[]>(`/api/projects/${encodeURIComponent(id)}/assets`, {
      method: "POST",
      body: form,
    });
  },

  deleteAsset: (id: string, assetId: string) =>
    req<{ ok: boolean }>(
      `/api/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}`,
      { method: "DELETE" },
    ),

  exportProject: (
    id: string,
    body: { width?: number; height?: number; fps?: number; codec?: string; crf?: number },
  ) =>
    req<{ jobId: string }>(`/api/projects/${encodeURIComponent(id)}/export`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  getExport: (jobId: string) =>
    req<{
      jobId: string;
      status: "queued" | "rendering" | "done" | "error";
      progress: number;
      outputUrl?: string;
      error?: string;
    }>(`/api/exports/${encodeURIComponent(jobId)}`),
};
