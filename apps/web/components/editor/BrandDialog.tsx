"use client";
import * as React from "react";
import { toast } from "sonner";
import { Sparkles, Plus, Trash2, Check, Loader2, Link2 } from "lucide-react";
import {
  engine,
  type BrandKit,
  type BrandKitInput,
  type PersonaEmojiPolicy,
} from "@/lib/engine-client";
import { ENGINE_URL } from "@/lib/config";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * M1 — Brand Kits manager. Create-from-URL (paste a brand page → ingested draft
 * with editable swatches, font samples, logo preview, voice), plus a fully
 * functional MANUAL create/edit path (the guaranteed-working core). List, edit,
 * delete, and ATTACH a kit to the current project so it renders on-brand.
 */

const EMOJI_POLICIES: PersonaEmojiPolicy[] = ["none", "sparing", "expressive", "food"];

type Draft = BrandKit | (BrandKitInput & { id?: string });

const BLANK: BrandKitInput = {
  name: "New brand",
  colors: {
    primary: "#111111",
    secondary: "#444444",
    accent: "#ff5a1f",
    background: "#ffffff",
    text: "#111111",
    extra: [],
  },
  fonts: { heading: "Georgia, serif", body: "Inter, system-ui, sans-serif" },
  voice: { tonePrompt: "", doWords: [], dontWords: [], emojiPolicy: "sparing" },
  hashtags: [],
};

function mediaUrl(u?: string): string | undefined {
  if (!u) return undefined;
  return u.startsWith("http") ? u : `${ENGINE_URL}${u}`;
}

export function BrandDialog({
  open,
  onClose,
  projectId,
  activeBrandKitId,
  onAttached,
}: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  activeBrandKitId?: string;
  onAttached: () => void;
}) {
  const [kits, setKits] = React.useState<BrandKit[]>([]);
  const [selId, setSelId] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState<Draft | null>(null);
  const [url, setUrl] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [notes, setNotes] = React.useState<string[]>([]);

  const reload = React.useCallback(() => {
    engine
      .listBrandKits()
      .then((r) => setKits(r.brandKits))
      .catch(() => {});
  }, []);

  React.useEffect(() => {
    if (open) {
      reload();
      setNotes([]);
    }
  }, [open, reload]);

  const select = (k: BrandKit) => {
    setSelId(k.id);
    setDraft({ ...k });
    setNotes([]);
  };

  const patch = (p: Partial<BrandKitInput>) =>
    setDraft((d) => (d ? ({ ...d, ...p } as Draft) : d));
  const patchColors = (p: Partial<BrandKitInput["colors"]>) =>
    setDraft((d) =>
      d ? ({ ...d, colors: { ...(d.colors as object), ...p } } as Draft) : d,
    );
  const patchFonts = (p: Partial<BrandKitInput["fonts"]>) =>
    setDraft((d) =>
      d ? ({ ...d, fonts: { ...(d.fonts as object), ...p } } as Draft) : d,
    );
  const patchVoice = (p: Partial<BrandKitInput["voice"]>) =>
    setDraft((d) =>
      d ? ({ ...d, voice: { ...(d.voice as object), ...p } } as Draft) : d,
    );

  const ingest = async () => {
    if (!/^https?:\/\//i.test(url)) {
      toast.error("Enter a full http(s) URL");
      return;
    }
    setBusy(true);
    try {
      const r = await engine.ingestBrandKit(url);
      setDraft({ ...r.draft });
      setSelId(null);
      setNotes(r.notes);
      if (r.autoExtractFailed) {
        toast.message("Couldn't auto-extract — edit the draft manually.");
      } else {
        toast.success("Ingested a draft — review and save.");
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Ingest failed");
    } finally {
      setBusy(false);
    }
  };

  const startBlank = () => {
    setDraft({ ...BLANK, colors: { ...BLANK.colors! }, fonts: { ...BLANK.fonts! }, voice: { ...BLANK.voice! } });
    setSelId(null);
    setNotes([]);
  };

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const body: BrandKitInput = {
        name: draft.name,
        sourceUrl: (draft as BrandKit).sourceUrl,
        logoUrl: (draft as BrandKit).logoUrl,
        colors: draft.colors,
        fonts: draft.fonts,
        voice: draft.voice,
        hashtags: draft.hashtags,
        cta: draft.cta,
        tagline: draft.tagline,
      };
      if ((draft as BrandKit).id) {
        const r = await engine.updateBrandKit((draft as BrandKit).id, body);
        toast.success(`Saved "${r.brandKit.name}"`);
        select(r.brandKit);
      } else {
        const r = await engine.createBrandKit(body);
        toast.success(`Created "${r.brandKit.name}"`);
        select(r.brandKit);
      }
      reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    try {
      await engine.deleteBrandKit(id);
      if (activeBrandKitId === id) {
        await engine.attachBrandKit(projectId, null).catch(() => {});
        onAttached();
      }
      if (selId === id) {
        setSelId(null);
        setDraft(null);
      }
      reload();
      toast.success("Deleted brand kit");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Delete failed");
    } finally {
      setBusy(false);
    }
  };

  const attach = async (id: string | null) => {
    setBusy(true);
    try {
      await engine.attachBrandKit(projectId, id);
      toast.success(id ? "Brand applied to project" : "Brand detached");
      onAttached();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Attach failed");
    } finally {
      setBusy(false);
    }
  };

  const colors = draft?.colors ?? BLANK.colors!;
  const isSaved = Boolean((draft as BrandKit | undefined)?.id);

  return (
    <Dialog open={open} onClose={onClose} title="Brand kits" className="max-w-3xl">
      <div className="flex gap-4" style={{ minHeight: 420 }}>
        {/* Left: list + create */}
        <div className="w-56 shrink-0 border-r border-line-1 pr-3">
          <div className="mb-2 flex gap-1.5">
            <Button size="sm" variant="ghost" onClick={startBlank} className="flex-1">
              <Plus className="mr-1 h-3.5 w-3.5" /> New
            </Button>
          </div>
          <div className="flex flex-col gap-1 overflow-y-auto" style={{ maxHeight: 360 }}>
            {kits.length === 0 && (
              <p className="px-1 py-2 text-[11px] text-ink-2">
                No brand kits yet. Paste a URL or create one manually.
              </p>
            )}
            {kits.map((k) => (
              <button
                key={k.id}
                onClick={() => select(k)}
                className={cn(
                  "flex items-center gap-2 rounded-control px-2 py-1.5 text-left text-[12.5px] transition-colors",
                  selId === k.id ? "bg-accent-soft text-accent" : "text-ink-1 hover:bg-bg-3",
                )}
              >
                <span
                  className="h-4 w-4 shrink-0 rounded-full border border-line-1"
                  style={{ background: k.colors.accent }}
                />
                <span className="flex-1 truncate">{k.name}</span>
                {activeBrandKitId === k.id && <Check className="h-3.5 w-3.5 text-accent" />}
              </button>
            ))}
          </div>
        </div>

        {/* Right: URL ingest + draft editor */}
        <div className="flex-1 overflow-y-auto pr-1" style={{ maxHeight: 400 }}>
          {/* URL ingest */}
          <div className="mb-3 flex items-center gap-2">
            <div className="flex flex-1 items-center gap-1.5 rounded-control border border-line-1 bg-bg-3 px-2">
              <Link2 className="h-3.5 w-3.5 text-ink-2" />
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://brand.com  →  auto-extract colors, fonts, logo"
                className="h-8 flex-1 bg-transparent text-[12.5px] text-ink-1 outline-none"
              />
            </div>
            <Button size="sm" onClick={ingest} disabled={busy}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              <span className="ml-1">Ingest</span>
            </Button>
          </div>

          {notes.length > 0 && (
            <ul className="mb-3 rounded-control border border-line-1 bg-bg-2 p-2 text-[11px] text-ink-2">
              {notes.map((n, i) => (
                <li key={i}>· {n}</li>
              ))}
            </ul>
          )}

          {!draft ? (
            <p className="mt-8 text-center text-[12px] text-ink-2">
              Select a kit, paste a URL, or create one manually.
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              {(draft as BrandKit).autoExtractFailed && (
                <div className="rounded-control border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11.5px] text-warn">
                  Couldn't auto-extract from the URL — edit the colors/fonts below.
                </div>
              )}

              <Field label="Name">
                <TextInput value={draft.name} onChange={(v) => patch({ name: v })} />
              </Field>

              {/* Logo preview */}
              {(draft as BrandKit).logoUrl && (
                <Field label="Logo">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={mediaUrl((draft as BrandKit).logoUrl)}
                    alt="logo"
                    className="h-14 rounded border border-line-1 bg-[repeating-conic-gradient(#333_0_25%,#222_0_50%)] object-contain p-1"
                  />
                </Field>
              )}

              {/* Color swatches */}
              <Field label="Colors">
                <div className="grid grid-cols-5 gap-2">
                  {(["primary", "secondary", "accent", "background", "text"] as const).map((role) => (
                    <label key={role} className="flex flex-col items-center gap-1">
                      <input
                        type="color"
                        value={colors[role]}
                        onChange={(e) => patchColors({ [role]: e.target.value })}
                        className="h-9 w-9 cursor-pointer rounded border border-line-1 bg-transparent p-0"
                      />
                      <span className="text-[9.5px] uppercase text-ink-2">{role}</span>
                    </label>
                  ))}
                </div>
              </Field>

              {/* Fonts */}
              <div className="grid grid-cols-2 gap-2">
                <Field label="Heading font">
                  <TextInput value={draft.fonts?.heading ?? ""} onChange={(v) => patchFonts({ heading: v })} />
                  <div className="mt-1 truncate text-[15px] text-ink-1" style={{ fontFamily: draft.fonts?.heading }}>
                    Aa Heading
                  </div>
                </Field>
                <Field label="Body font">
                  <TextInput value={draft.fonts?.body ?? ""} onChange={(v) => patchFonts({ body: v })} />
                  <div className="mt-1 truncate text-[13px] text-ink-1" style={{ fontFamily: draft.fonts?.body }}>
                    Aa body text
                  </div>
                </Field>
              </div>

              {/* Voice */}
              <Field label="Voice / tone">
                <textarea
                  value={draft.voice?.tonePrompt ?? ""}
                  onChange={(e) => patchVoice({ tonePrompt: e.target.value })}
                  rows={2}
                  className="w-full resize-none rounded-control border border-line-1 bg-bg-3 px-2 py-1 text-[12px] text-ink-1 outline-none focus:border-accent"
                />
              </Field>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Emoji policy">
                  <select
                    value={draft.voice?.emojiPolicy ?? "sparing"}
                    onChange={(e) => patchVoice({ emojiPolicy: e.target.value as PersonaEmojiPolicy })}
                    className="h-8 w-full rounded-control border border-line-1 bg-bg-3 px-2 text-[12px] text-ink-1"
                  >
                    {EMOJI_POLICIES.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="CTA">
                  <TextInput value={draft.cta ?? ""} onChange={(v) => patch({ cta: v })} />
                </Field>
              </div>
              <Field label="Hashtags (space-separated)">
                <TextInput
                  value={(draft.hashtags ?? []).join(" ")}
                  onChange={(v) => patch({ hashtags: v.split(/\s+/).filter(Boolean) })}
                />
              </Field>

              {/* Actions */}
              <div className="mt-1 flex items-center gap-2 border-t border-line-1 pt-3">
                <Button size="sm" onClick={save} disabled={busy}>
                  {isSaved ? "Save changes" : "Create kit"}
                </Button>
                {isSaved && (
                  <>
                    <Button
                      size="sm"
                      variant={activeBrandKitId === (draft as BrandKit).id ? "ghost" : "default"}
                      onClick={() =>
                        attach(
                          activeBrandKitId === (draft as BrandKit).id
                            ? null
                            : (draft as BrandKit).id,
                        )
                      }
                      disabled={busy}
                    >
                      {activeBrandKitId === (draft as BrandKit).id ? "Detach from project" : "Apply to project"}
                    </Button>
                    <button
                      onClick={() => remove((draft as BrandKit).id)}
                      className="ml-auto text-ink-2 transition-colors hover:text-danger"
                      title="Delete kit"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="mb-1 block text-[10.5px] font-medium uppercase tracking-wide text-ink-2">
        {label}
      </label>
      {children}
    </div>
  );
}

function TextInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 w-full rounded-control border border-line-1 bg-bg-3 px-2 text-[12.5px] text-ink-1 outline-none focus:border-accent"
    />
  );
}
