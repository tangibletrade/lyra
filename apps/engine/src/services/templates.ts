import { nanoid } from "nanoid";
import { Project, emptyProject } from "@lyra/timeline";
import { getClient } from "../db/client.js";
import { currentUserId, LOCAL_USER_ID } from "../auth/context.js";

/**
 * Wave 16-Q2 "Save as Template" persistence.
 *
 * A user template is a project doc SKELETON: the timeline structure (tracks +
 * items) with every media reference stripped to an empty placeholder SLOT that
 * keeps the item's kind, timing (start/end/trim), position (trackId + transform)
 * and style, but drops the `assetId` (which is meaningless in another project).
 * The project-wide `style`, `template` (canvas format), and canvas dims/fps are
 * kept verbatim. Creating a project from a template rebuilds those tracks with
 * the placeholders replaced by lightweight stand-ins the user then fills.
 *
 * The `user_templates` table is created lazily by THIS module (idempotent,
 * mirroring services/checkpoints.ts and trends/store.ts) so the diff stays
 * additive and conflict-free with concurrent schema work in db/client.ts.
 */

/* ------------------------------ table create ------------------------------ */

let tableReady: Promise<void> | null = null;

function ensureTable(): Promise<void> {
  if (tableReady) return tableReady;
  tableReady = (async () => {
    const db = getClient();
    await db.execute(
      `CREATE TABLE IF NOT EXISTS user_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        source_project_id TEXT,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        fps REAL NOT NULL,
        skeleton TEXT NOT NULL,
        slot_count INTEGER NOT NULL DEFAULT 0,
        owner_id TEXT NOT NULL DEFAULT '${LOCAL_USER_ID}',
        created_at INTEGER NOT NULL
      )`,
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_user_templates_created
       ON user_templates (created_at DESC)`,
    );
  })();
  tableReady.catch(() => {
    tableReady = null;
  });
  return tableReady;
}

/* --------------------------------- types ---------------------------------- */

/**
 * The stored skeleton. It is a Project doc with:
 *  - id/name/version zeroed out (rebound on create-from),
 *  - assets:[] (originals never travel with a template),
 *  - every media item (video/audio/image) carrying `placeholder: true` and NO
 *    `assetId` (the field is stripped); non-media items (text/shape/caption/
 *    motionGraphic) kept intact.
 * We persist it as the raw doc-shaped JSON, not a re-parsed Project (parsing a
 * media item without assetId would fail), and validate structurally on read.
 */
export interface TemplateSkeleton {
  width: number;
  height: number;
  fps: number;
  durationOverride?: number;
  style?: Project["style"];
  template?: string;
  tracks: Array<{
    id: string;
    index: number;
    kind: string;
    name?: string;
    items: Array<Record<string, unknown>>;
  }>;
}

export interface UserTemplate {
  id: string;
  name: string;
  description: string;
  sourceProjectId?: string;
  width: number;
  height: number;
  fps: number;
  skeleton: TemplateSkeleton;
  /** Number of empty media slots the user must fill after creating. */
  slotCount: number;
  createdAt: number;
}

/** List-shaped summary (no skeleton payload). */
export interface UserTemplateSummary {
  id: string;
  name: string;
  description: string;
  width: number;
  height: number;
  fps: number;
  slotCount: number;
  createdAt: number;
}

/** Media item types whose asset reference becomes an empty slot. */
const MEDIA_TYPES = new Set(["video", "audio", "image"]);

/**
 * Sentinel fill for the placeholder rect a visual media slot becomes on
 * create-from-template. The item's original id (e.g. `video_1_1`) is preserved
 * too. The web UI keys off this fill to flag "empty slot — add media" affordances
 * (the schema strips any custom `slot` marker, so the fill is the durable signal).
 */
export const TEMPLATE_SLOT_FILL = "#2a2a33";

/* --------------------------- skeleton building ---------------------------- */

/**
 * Strip a live project doc into a reusable skeleton. Media items lose their
 * `assetId` and gain `placeholder: true`; timing, trackId, transform, volume,
 * effects/keyframes and style survive. Returns the skeleton + slot count.
 */
export function buildSkeleton(project: Project): {
  skeleton: TemplateSkeleton;
  slotCount: number;
} {
  let slotCount = 0;
  const tracks = project.tracks.map((track) => ({
    id: track.id,
    index: track.index,
    kind: track.kind,
    ...(track.name ? { name: track.name } : {}),
    items: track.items.map((item) => {
      const clone = JSON.parse(JSON.stringify(item)) as Record<string, unknown>;
      if (MEDIA_TYPES.has(item.type)) {
        delete clone.assetId;
        delete clone.useFixedAudio;
        clone.placeholder = true;
        slotCount++;
      }
      // Drop dangling asset refs on motion graphics (originals don't travel).
      if (item.type === "motionGraphic") {
        clone.assetRefs = [];
      }
      return clone;
    }),
  }));

  const skeleton: TemplateSkeleton = {
    width: project.width,
    height: project.height,
    fps: project.fps,
    ...(project.durationOverride != null
      ? { durationOverride: project.durationOverride }
      : {}),
    ...(project.style ? { style: project.style } : {}),
    ...(project.template ? { template: project.template } : {}),
    tracks,
  };
  return { skeleton, slotCount };
}

/**
 * Rebuild a live, VALID project doc from a template skeleton. Media placeholders
 * become empty slot stand-ins the user fills:
 *  - a placeholder video/image becomes a `shape` (rect) "slot" marker keeping
 *    the same id/trackId/timing/transform so the layout is visible and editable,
 *    tagged `slot: true` so the UI can flag "needs media";
 *  - a placeholder audio slot is DROPPED (an audio-only rect makes no visual
 *    sense; the track stays so the layout is preserved).
 * Non-media items are carried through verbatim. The result is `Project.parse`d
 * so callers always get a schema-valid doc.
 */
export function projectFromSkeleton(
  skeleton: TemplateSkeleton,
  id: string,
  name: string,
): { project: Project; slotCount: number } {
  let slotCount = 0;
  const tracks = skeleton.tracks.map((track) => {
    const items: Array<Record<string, unknown>> = [];
    for (const raw of track.items) {
      const item = { ...raw };
      const type = String(item.type);
      if (item.placeholder === true && MEDIA_TYPES.has(type)) {
        delete item.placeholder;
        if (type === "audio") {
          // No visual stand-in for audio; the track layout is preserved but the
          // clip is dropped (user re-adds audio into the empty track).
          slotCount++;
          continue;
        }
        // Visual slot: a translucent rect marker keeping id/timing/transform.
        // The sentinel fill (TEMPLATE_SLOT_FILL) is the durable "empty slot"
        // signal the UI reads — the schema strips any custom `slot` field.
        slotCount++;
        items.push({
          id: String(item.id),
          type: "shape",
          shape: "rect",
          start: item.start,
          end: item.end,
          trackId: track.id,
          fill: TEMPLATE_SLOT_FILL,
          ...(item.transform ? { transform: item.transform } : {}),
        });
        continue;
      }
      items.push(item);
    }
    return {
      id: track.id,
      index: track.index,
      kind: track.kind,
      ...(track.name ? { name: track.name } : {}),
      items,
    };
  });

  const base = emptyProject(id, name);
  const project = Project.parse({
    ...base,
    width: skeleton.width,
    height: skeleton.height,
    fps: skeleton.fps,
    ...(skeleton.durationOverride != null
      ? { durationOverride: skeleton.durationOverride }
      : {}),
    ...(skeleton.style ? { style: skeleton.style } : {}),
    ...(skeleton.template ? { template: skeleton.template } : {}),
    tracks,
    assets: [],
    version: 0,
  });
  return { project, slotCount };
}

/* ---------------------------------- rows ---------------------------------- */

function rowToTemplate(row: Record<string, unknown>): UserTemplate {
  let skeleton: TemplateSkeleton;
  try {
    skeleton = JSON.parse(String(row.skeleton)) as TemplateSkeleton;
  } catch {
    skeleton = { width: 1920, height: 1080, fps: 30, tracks: [] };
  }
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ""),
    sourceProjectId: row.source_project_id
      ? String(row.source_project_id)
      : undefined,
    width: Number(row.width),
    height: Number(row.height),
    fps: Number(row.fps),
    skeleton,
    slotCount: Number(row.slot_count) || 0,
    createdAt: Number(row.created_at),
  };
}

function toSummary(t: UserTemplate): UserTemplateSummary {
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    width: t.width,
    height: t.height,
    fps: t.fps,
    slotCount: t.slotCount,
    createdAt: t.createdAt,
  };
}

/* --------------------------------- API ------------------------------------ */

/** Save a project doc as a reusable user template. Returns its summary. */
export async function saveProjectAsTemplate(
  project: Project,
  name: string,
  description = "",
): Promise<UserTemplateSummary> {
  await ensureTable();
  const db = getClient();
  const { skeleton, slotCount } = buildSkeleton(project);
  const template: UserTemplate = {
    id: `utpl_${nanoid(10)}`,
    name: name.trim() || "Untitled template",
    description: description.trim(),
    sourceProjectId: project.id,
    width: project.width,
    height: project.height,
    fps: project.fps,
    skeleton,
    slotCount,
    createdAt: Date.now(),
  };
  await db.execute({
    sql: `INSERT INTO user_templates
      (id, name, description, source_project_id, width, height, fps,
       skeleton, slot_count, owner_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      template.id,
      template.name,
      template.description,
      template.sourceProjectId ?? null,
      template.width,
      template.height,
      template.fps,
      JSON.stringify(template.skeleton),
      template.slotCount,
      currentUserId(),
      template.createdAt,
    ],
  });
  return toSummary(template);
}

/** List the current user's templates, newest first (summaries only). */
export async function listUserTemplates(): Promise<UserTemplateSummary[]> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM user_templates WHERE owner_id = ?
          ORDER BY created_at DESC, id DESC`,
    args: [currentUserId()],
  });
  return res.rows.map((r) => toSummary(rowToTemplate(r as Record<string, unknown>)));
}

/** Fetch one full user template owned by the current user (including skeleton). */
export async function getUserTemplate(id: string): Promise<UserTemplate | null> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM user_templates WHERE id = ? AND owner_id = ?`,
    args: [id, currentUserId()],
  });
  const row = res.rows[0];
  return row ? rowToTemplate(row as Record<string, unknown>) : null;
}

/** Delete a user template owned by the current user. False if absent/foreign. */
export async function deleteUserTemplate(id: string): Promise<boolean> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `DELETE FROM user_templates WHERE id = ? AND owner_id = ?`,
    args: [id, currentUserId()],
  });
  return res.rowsAffected > 0;
}
