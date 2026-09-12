import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

/**
 * Resumable uploads are the phone path: a 3 GB clip over cellular must survive
 * a dropped connection without starting over. These drive the routes with
 * real bytes through the Hono app and check the reassembled file is exact, a
 * wrong offset is refused with the true one, and completion ingests the part
 * by moving it (no second copy).
 */

const scratch = mkdtempSync(resolve(tmpdir(), "lyra-uploads-"));
process.env.LYRA_DATA_DIR = scratch;
process.env.LYRA_MODELS_OFFLINE = "1";

type Mod = {
  app: import("hono").Hono;
  createProject: typeof import("../../db/repo.js").createProject;
  getAsset: typeof import("../../db/repo.js").getAsset;
  initDb: typeof import("../../db/client.js").initDb;
  ensureOwnerColumns: typeof import("../../auth/ownership.js").ensureOwnerColumns;
  ProjectSchema: typeof import("@lyra/timeline").Project;
};
let m: Mod;

beforeAll(async () => {
  const { Hono } = await import("hono");
  const { assetsRoute } = await import("../assets.js");
  const repo = await import("../../db/repo.js");
  const client = await import("../../db/client.js");
  const ownership = await import("../../auth/ownership.js");
  const timeline = await import("@lyra/timeline");
  const app = new Hono();
  app.route("/api/projects", assetsRoute);
  m = {
    app,
    createProject: repo.createProject,
    getAsset: repo.getAsset,
    initDb: client.initDb,
    ensureOwnerColumns: ownership.ensureOwnerColumns,
    ProjectSchema: timeline.Project,
  };
  await m.initDb();
  await m.ensureOwnerColumns();
  await m.createProject(
    m.ProjectSchema.parse({ id: "proj_up", name: "uploads", width: 1080, height: 1920, fps: 30, version: 1, tracks: [] }),
  );
});

const json = (r: Response) => r.json() as Promise<Record<string, unknown>>;

describe("resumable uploads", () => {
  it("reassembles chunks exactly, refuses a wrong offset, and ingests on complete", async () => {
    const bytes = Buffer.alloc(3_000_000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff;

    const open = await m.app.request("/api/projects/proj_up/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filename: "day.mp4", size: bytes.length, mime: "video/mp4" }),
    });
    expect(open.status).toBe(201);
    const { uploadId } = (await json(open)) as { uploadId: string };

    // First chunk.
    const c1 = await m.app.request(`/api/projects/proj_up/uploads/${uploadId}?offset=0`, {
      method: "PUT",
      body: bytes.subarray(0, 1_000_000),
    });
    expect(c1.status).toBe(200);
    expect((await json(c1)).received).toBe(1_000_000);

    // A retried first chunk (the reply got lost) is refused with the real offset.
    const dup = await m.app.request(`/api/projects/proj_up/uploads/${uploadId}?offset=0`, {
      method: "PUT",
      body: bytes.subarray(0, 1_000_000),
    });
    expect(dup.status).toBe(409);
    expect((await json(dup)).received).toBe(1_000_000);

    // Resume: ask where we are, then send the rest.
    const st = await m.app.request(`/api/projects/proj_up/uploads/${uploadId}`);
    expect((await json(st)).received).toBe(1_000_000);
    const c2 = await m.app.request(`/api/projects/proj_up/uploads/${uploadId}?offset=1000000`, {
      method: "PUT",
      body: bytes.subarray(1_000_000),
    });
    expect((await json(c2)).received).toBe(bytes.length);

    // Complete → an asset row, the original moved into place, part gone.
    const done = await m.app.request(`/api/projects/proj_up/uploads/${uploadId}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(done.status).toBe(201);
    const asset = (await json(done)) as { id: string; originalUrl: string; status: string };
    expect(asset.status).toBe("processing");
    const original = resolve(scratch, "media", asset.originalUrl.replace(/^\/media\//, ""));
    expect(Buffer.compare(await readFile(original), bytes)).toBe(0);
    await expect(stat(resolve(scratch, "uploads", `${uploadId}.part`))).rejects.toThrow();
    expect(await m.getAsset("proj_up", asset.id)).not.toBeNull();
  });

  it("refuses completion before every byte has landed", async () => {
    const open = await m.app.request("/api/projects/proj_up/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filename: "short.mp4", size: 10, mime: "video/mp4" }),
    });
    const { uploadId } = (await json(open)) as { uploadId: string };
    await m.app.request(`/api/projects/proj_up/uploads/${uploadId}?offset=0`, {
      method: "PUT",
      body: Buffer.from("12345"),
    });
    const done = await m.app.request(`/api/projects/proj_up/uploads/${uploadId}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(done.status).toBe(409);
    expect((await json(done)).received).toBe(5);
  });

  it("rejects unsupported file types up front", async () => {
    const open = await m.app.request("/api/projects/proj_up/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filename: "notes.txt", size: 10, mime: "text/plain" }),
    });
    expect(open.status).toBe(415);
  });
});
