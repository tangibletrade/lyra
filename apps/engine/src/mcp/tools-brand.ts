import { z } from "zod";
import {
  guard,
  jsonContent,
  resolveProjectId,
  loadProject,
  contextLite,
  type ToolResult,
} from "./helpers.js";
import { applyOps } from "../services/apply-ops.js";
import { currentMutationSourceKind } from "./mutation-context.js";
import {
  listBrandKits,
  getBrandKit,
  createBrandKit,
  updateBrandKit,
  type NewBrandKit,
} from "../brand/store.js";
import { ingestBrandKit } from "../brand/ingest.js";
import { brandProjectStyle } from "../brand/apply.js";

/**
 * M1 — Brand Kit MCP tools, in their own optional module (loaded by tools.ts via
 * loadOptionalToolModules, same flat-register pattern as persona/farm/audio).
 *
 *   ingestBrandKit  — extract a DRAFT kit from a URL (not saved)
 *   createBrandKit  — save a kit (owner-scoped)
 *   listBrandKits   — list the caller's kits
 *   updateBrandKit  — edit a kit
 *   applyBrandKit   — attach a kit to a project + derive/apply its project style
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BrandToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterBrandTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: BrandToolHandler,
) => void;

export interface BrandToolDeps {
  [k: string]: unknown;
}

const projectIdParam = {
  projectId: z
    .string()
    .optional()
    .describe("Target project id. Optional — falls back to the active project, or the sole project if only one exists."),
};

const colorsSchema = z
  .object({
    primary: z.string().optional(),
    secondary: z.string().optional(),
    accent: z.string().optional(),
    background: z.string().optional(),
    text: z.string().optional(),
    extra: z.array(z.string()).optional(),
  })
  .optional();

const fontsSchema = z
  .object({ heading: z.string().optional(), body: z.string().optional() })
  .optional();

const voiceSchema = z
  .object({
    tonePrompt: z.string().optional(),
    doWords: z.array(z.string()).optional(),
    dontWords: z.array(z.string()).optional(),
    emojiPolicy: z.enum(["none", "sparing", "expressive", "food"]).optional(),
  })
  .optional();

const kitFields = {
  name: z.string().describe("Display name."),
  sourceUrl: z.string().optional(),
  logoUrl: z.string().optional(),
  logoMarkUrl: z.string().optional(),
  colors: colorsSchema,
  fonts: fontsSchema,
  voice: voiceSchema,
  hashtags: z.array(z.string()).optional(),
  cta: z.string().optional(),
  tagline: z.string().optional(),
};

export function registerBrandTools(
  register: RegisterBrandTool,
  _deps: BrandToolDeps = {},
): void {
  void _deps;

  register(
    "ingestBrandKit",
    "Ingest a brand's identity (exact colors, fonts, logo, voice, hashtags, tagline) from a URL (website / Instagram / brand page) into a DRAFT brand kit. Does NOT save it — returns the draft for review; call createBrandKit to persist. Robust: if the page is JS-heavy and yields no colors (e.g. Instagram HTML), returns sensible defaults with autoExtractFailed=true so you edit manually.",
    { url: z.string().describe("The brand page URL (http/https).") },
    async (args: { url: string }) =>
      guard(async () => {
        if (!/^https?:\/\//i.test(args.url)) {
          throw new Error("INVALID_ARGS: url must be http/https.");
        }
        const result = await ingestBrandKit(args.url);
        return jsonContent(result);
      }),
  );

  register(
    "createBrandKit",
    "Save a brand kit (owner-scoped, private to you). Requires name; optional colors {primary,secondary,accent,background,text,extra}, fonts {heading,body} (web-safe CSS stacks), voice {tonePrompt,doWords,dontWords,emojiPolicy}, hashtags, cta, tagline, logoUrl, sourceUrl. Pass the draft from ingestBrandKit (with any edits).",
    kitFields,
    async (args: NewBrandKit) =>
      guard(async () => {
        const kit = await createBrandKit(args);
        return jsonContent({ brandKit: kit, summary: `Created brand kit "${kit.name}".` });
      }),
  );

  register(
    "listBrandKits",
    "List your saved brand kits with all fields (colors, fonts, voice, hashtags, cta, tagline, logo). Attach one to a project with applyBrandKit.",
    {},
    async () =>
      guard(async () => {
        const brandKits = await listBrandKits();
        return jsonContent({ brandKits });
      }),
  );

  register(
    "updateBrandKit",
    "Update a saved brand kit by id. Any provided field replaces the stored value (colors/fonts/voice deep-merge). Returns the updated kit.",
    {
      brandKitId: z.string(),
      ...Object.fromEntries(
        Object.entries(kitFields).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()]),
      ),
    },
    async (args: { brandKitId: string } & Partial<NewBrandKit>) =>
      guard(async () => {
        const { brandKitId, ...patch } = args;
        const kit = await updateBrandKit(brandKitId, patch);
        if (!kit) throw new Error(`BRAND_KIT_NOT_FOUND: ${brandKitId}`);
        return jsonContent({ brandKit: kit, summary: `Updated brand kit "${kit.name}".` });
      }),
  );

  register(
    "applyBrandKit",
    "Attach a brand kit to a project (or pass brandKitId null to detach). Sets project.brandKitId AND derives a project-wide style (brand colors + fonts) so every caption, text item, and motion graphic renders on-brand, and injects a brand block into the chat prompt + getAgentOverview. Existing unstyled items pick up the brand look on the next render.",
    {
      ...projectIdParam,
      brandKitId: z.string().nullable().describe("Brand kit id to attach, or null to detach."),
    },
    async (args: { projectId?: string; brandKitId: string | null }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        await loadProject(id);
        let style: unknown | null = null;
        let kitName: string | undefined;
        if (args.brandKitId) {
          const kit = await getBrandKit(args.brandKitId);
          if (!kit) {
            throw new Error(`BRAND_KIT_NOT_FOUND: ${args.brandKitId}. Call listBrandKits for valid ids.`);
          }
          style = brandProjectStyle(kit);
          kitName = kit.name;
        } else {
          style = null; // detach → clear the derived brand style
        }
        const { project, version } = await applyOps(
          id,
          [{ op: "setProjectBrandKit", args: { brandKitId: args.brandKitId, style } }],
          { source: { kind: currentMutationSourceKind(), label: "applyBrandKit" } },
        );
        return jsonContent({
          version,
          brandKitId: args.brandKitId,
          summary: args.brandKitId
            ? `Project is now on-brand with the "${kitName}" brand kit.`
            : "Detached the project's brand kit.",
          contextLite: contextLite(project),
        });
      }),
  );
}
