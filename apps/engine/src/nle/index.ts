import { resolve } from "node:path";
import type { Project } from "@lyra/timeline";
import { getProject, listAssets, type AssetMeta } from "../db/repo.js";
import { MEDIA_DIR } from "../paths.js";
import {
  projectToFcpxml,
  type FcpAssetFile,
  type FcpxmlResult,
} from "./fcpxml.js";
import { projectToEdl, type EdlResult } from "./edl.js";

export { projectToFcpxml, escapeXml, secondsToRational, frameDurationString, frameDurationRational, pathToFileUrl } from "./fcpxml.js";
export type { FcpxmlResult, FcpAssetFile } from "./fcpxml.js";
export { projectToEdl, secondsToTimecode } from "./edl.js";
export type { EdlResult } from "./edl.js";

/**
 * G2 — NLE export orchestration (owner-scoped).
 *
 * These are the shared entry points the REST route and the MCP `exportNLE` tool
 * both call. They read the project + assets through the OWNER-SCOPED repo
 * (`getProject` / `listAssets`), so a user can only export a project they own —
 * a mismatched owner sees `null` and the caller returns 404 (H1 isolation).
 */

/** Map an asset's `originalUrl` (`/media/{p}/{a}/file.ext`) to an absolute path. */
function assetAbsPath(asset: AssetMeta): string | null {
  const prefix = "/media/";
  if (!asset.originalUrl.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, asset.originalUrl.slice(prefix.length));
}

/** Build the assetId → resolved-file map used by the FCPXML/EDL generators. */
function buildAssetFiles(assets: AssetMeta[]): Map<string, FcpAssetFile> {
  const map = new Map<string, FcpAssetFile>();
  for (const a of assets) {
    const absPath = assetAbsPath(a);
    if (!absPath) continue;
    map.set(a.id, {
      assetId: a.id,
      absPath,
      kind: a.kind,
      filename: a.filename,
      duration: a.duration,
      width: a.width,
      height: a.height,
      hasAudio: a.hasAudio,
    });
  }
  return map;
}

export interface NleExport {
  project: Project;
  /** Sanitized base filename (no extension), from the project name. */
  baseName: string;
}

/** Sanitize a project name into a safe download filename base. */
export function safeBaseName(name: string): string {
  const cleaned = (name || "timeline")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length ? cleaned : "timeline";
}

/**
 * Owner-scoped FCPXML export. Returns null when the project does not exist for
 * the current user (→ 404). Otherwise the XML + a base filename + drop notes.
 */
export async function exportProjectFcpxml(
  projectId: string,
): Promise<{ result: FcpxmlResult; baseName: string } | null> {
  const row = await getProject(projectId);
  if (!row) return null;
  const assets = await listAssets(projectId);
  const assetFiles = buildAssetFiles(assets);
  const result = projectToFcpxml(row.project, { assetFiles });
  return { result, baseName: safeBaseName(row.project.name) };
}

/**
 * Owner-scoped EDL export. Returns null when the project does not exist for the
 * current user (→ 404). Otherwise the EDL text + base filename + notes.
 */
export async function exportProjectEdl(
  projectId: string,
): Promise<{ result: EdlResult; baseName: string } | null> {
  const row = await getProject(projectId);
  if (!row) return null;
  const assets = await listAssets(projectId);
  const assetNames = new Map<string, string>();
  for (const a of assets) assetNames.set(a.id, a.filename);
  const result = projectToEdl(row.project, { assetNames });
  return { result, baseName: safeBaseName(row.project.name) };
}
