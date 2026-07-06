import { ENGINE_URL } from "./config";

/**
 * Wave 9 trend-scout client. Covers the community-preset list, manual refresh,
 * scout status/settings, and archive/delete. Kept separate from the other
 * clients to avoid clobbering concurrent edits.
 */

export interface CommunityPreset {
  id: string;
  name: string;
  title: string;
  category: string;
  description: string;
  sourceNote: string;
  code: string;
  defaultProps: Record<string, unknown>;
  durationHint: number;
  previewFrame: number;
  createdAt: number;
  source: "trending";
}

export interface TrendStatus {
  enabled: boolean;
  enabledSetting: boolean | null;
  hasApiKey: boolean;
  intervalDays: number;
  lastRun: number | null;
  running: boolean;
}

export interface RefreshResult {
  ok: boolean;
  created: number;
  scouted: number;
  duplicates: number;
  rejected: number;
  llm: string;
  createdPresets: Array<{ id: string; title: string }>;
}

export class TrendsError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = "ERROR") {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "TrendsError";
  }
}

async function jreq<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${ENGINE_URL}${path}`, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const code = body?.error?.code ?? "ERROR";
    const message = body?.error?.message ?? res.statusText;
    throw new TrendsError(res.status, message, code);
  }
  return body as T;
}

export const trendsApi = {
  list: () =>
    jreq<{ presets: CommunityPreset[]; count: number }>(
      `/api/presets/community`,
    ),

  status: () => jreq<TrendStatus>(`/api/trends/status`),

  refresh: () => jreq<RefreshResult>(`/api/trends/refresh`, { method: "POST" }),

  saveSettings: (body: { enabled?: boolean; intervalDays?: number }) =>
    jreq<{ ok: boolean; enabled: boolean; intervalDays: number }>(
      `/api/trends/settings`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  archive: (id: string) =>
    jreq<{ ok: boolean; id: string }>(
      `/api/presets/community/${encodeURIComponent(id)}/archive`,
      { method: "POST" },
    ),

  remove: (id: string) =>
    jreq<{ ok: boolean; id: string }>(
      `/api/presets/community/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
};
