"use client";
import * as React from "react";
import { toast } from "sonner";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { chatApi, type ChatSettingsResponse } from "@/lib/chat-client";
import { trendsApi, type TrendStatus } from "@/lib/trends-client";
import { engine, type StockSettingsResponse } from "@/lib/engine-client";

/**
 * API key / model settings. Posts to /api/settings/chat. The key is never shown
 * in full (server masks it); leaving the field blank keeps the stored key.
 */
export function ChatSettingsDialog({
  open,
  onClose,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  onSaved?: (s: ChatSettingsResponse) => void;
}) {
  const [settings, setSettings] = React.useState<ChatSettingsResponse | null>(null);
  const [provider, setProvider] = React.useState("");
  const [apiKey, setApiKey] = React.useState("");
  const [model, setModel] = React.useState("");
  const [openaiKey, setOpenaiKey] = React.useState("");
  const [openaiUrl, setOpenaiUrl] = React.useState("");
  const [openaiModel, setOpenaiModel] = React.useState("");
  const [ollamaUrl, setOllamaUrl] = React.useState("");
  const [ollamaModel, setOllamaModel] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  // Wave 9I: trend-scout settings.
  const [trend, setTrend] = React.useState<TrendStatus | null>(null);
  const [trendEnabled, setTrendEnabled] = React.useState(true);
  const [trendInterval, setTrendInterval] = React.useState("7");
  // Wave 15-P2: stock-provider integration keys.
  const [stock, setStock] = React.useState<StockSettingsResponse | null>(null);
  const [pexelsKey, setPexelsKey] = React.useState("");
  const [freesoundKey, setFreesoundKey] = React.useState("");

  React.useEffect(() => {
    if (!open) return;
    chatApi
      .getSettings()
      .then((s) => {
        setSettings(s);
        setProvider(s.provider ?? "");
        setModel(s.model ?? "");
        setOpenaiUrl(s.openaiBaseUrl ?? "");
        setOpenaiModel(s.openaiModel ?? "");
        setOllamaUrl(s.ollamaBaseUrl ?? "");
        setOllamaModel(s.ollamaModel ?? "");
        setApiKey("");
        setOpenaiKey("");
      })
      .catch(() => {});
    trendsApi
      .status()
      .then((t) => {
        setTrend(t);
        setTrendEnabled(t.enabledSetting ?? t.enabled);
        setTrendInterval(String(t.intervalDays));
      })
      .catch(() => {});
    engine
      .getStockSettings()
      .then((s) => {
        setStock(s);
        setPexelsKey("");
        setFreesoundKey("");
      })
      .catch(() => {});
  }, [open]);

  const save = async () => {
    setSaving(true);
    try {
      const body: Record<string, string> = { model, provider };
      if (apiKey.trim()) body.apiKey = apiKey.trim();
      if (openaiKey.trim()) body.openaiApiKey = openaiKey.trim();
      body.openaiBaseUrl = openaiUrl.trim();
      body.openaiModel = openaiModel.trim();
      body.ollamaBaseUrl = ollamaUrl.trim();
      body.ollamaModel = ollamaModel.trim();
      const res = await chatApi.saveSettings(body);
      setSettings(res);
      setApiKey("");
      setOpenaiKey("");
      // Persist trend-scout settings too (best-effort; don't block chat save).
      const days = Number(trendInterval);
      await trendsApi
        .saveSettings({
          enabled: trendEnabled,
          intervalDays: Number.isFinite(days) && days > 0 ? Math.round(days) : 7,
        })
        .catch(() => {});
      // Persist stock integration keys (only send changed fields; blank keeps).
      if (pexelsKey.trim() || freesoundKey.trim()) {
        const stockBody: { pexelsKey?: string; freesoundKey?: string } = {};
        if (pexelsKey.trim()) stockBody.pexelsKey = pexelsKey.trim();
        if (freesoundKey.trim()) stockBody.freesoundKey = freesoundKey.trim();
        await engine.saveStockSettings(stockBody).catch(() => {});
      }
      toast.success("Chat settings saved");
      onSaved?.(res);
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const keyStatus = settings?.keyUnreadable
    ? "A key is stored but this server can no longer read it (its DATA_KEY changed). Paste the key again."
    : settings?.hasApiKey
      ? `Stored key: ${settings.apiKeyMasked ?? "••••"}`
      : settings?.hasEnvKey
        ? "Using ANTHROPIC_API_KEY from the environment"
        : "No API key set";

  return (
    <Dialog open={open} onClose={onClose} title="Chat settings" className="max-w-lg">
      <div className="flex flex-col gap-4">
        <p className="text-xs leading-relaxed text-ink-1">
          Bring your own key — Anthropic, OpenAI, any OpenAI-compatible provider
          (Groq, OpenRouter, Together, DeepSeek, LM Studio, vLLM…), or a local
          Ollama. Keys are stored locally on this self-hosted engine and only
          sent to the provider you configure. Leave a key field blank to keep
          the existing key.
        </p>

        <Field label="Provider" hint="Auto picks the first configured backend">
          <select
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
            className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent"
          >
            <option value="">Auto (Anthropic → OpenAI → Ollama)</option>
            <option value="anthropic">Anthropic</option>
            <option value="openai">OpenAI / compatible</option>
            <option value="ollama">Ollama (local)</option>
          </select>
        </Field>

        <details className="rounded-card border border-line-0 bg-bg-2 p-2" open={!provider || provider === "anthropic"}>
          <summary className="cursor-pointer text-xs font-medium text-ink-1">
            Anthropic
          </summary>
          <div className="mt-2 flex flex-col gap-3">
            {settings?.keyUnreadable && (
              <p className="rounded-card border border-warn/40 bg-warn/10 px-2.5 py-2 text-[12px] leading-snug text-ink-0">
                Your saved key stopped working because the server&apos;s encryption key changed
                (a redeploy regenerated DATA_KEY). Paste the key once more. If this keeps
                happening, the deployment is regenerating DATA_KEY on every restart.
              </p>
            )}
            <Field label="Anthropic API key" hint={keyStatus}>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="sk-ant-…"
                className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent"
              />
            </Field>
            <Field
              label="Model"
              hint={`Default ${settings?.defaultModel ?? "claude-sonnet-5"} · budget ${settings?.budgetModel ?? "claude-haiku-4-5"}`}
            >
              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={settings?.defaultModel ?? "claude-sonnet-5"}
                className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent"
              />
            </Field>
          </div>
        </details>

        <details className="rounded-card border border-line-0 bg-bg-2 p-2" open={provider === "openai"}>
          <summary className="cursor-pointer text-xs font-medium text-ink-1">
            OpenAI / compatible
          </summary>
          <div className="mt-2 flex flex-col gap-3">
            <Field
              label="API key"
              hint={
                settings?.hasOpenaiKey
                  ? `Stored: ${settings.openaiKeyMasked}`
                  : settings?.hasEnvOpenaiKey
                    ? "Using OPENAI_API_KEY (env)"
                    : "Optional for keyless local servers"
              }
            >
              <input
                type="password"
                value={openaiKey}
                onChange={(e) => setOpenaiKey(e.target.value)}
                placeholder="sk-…"
                className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent"
              />
            </Field>
            <Field
              label="Base URL"
              hint="blank = api.openai.com; set for Groq/OpenRouter/LM Studio…"
            >
              <input
                value={openaiUrl}
                onChange={(e) => setOpenaiUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent"
              />
            </Field>
            <Field label="Model" hint="must support tool calling">
              <input
                value={openaiModel}
                onChange={(e) => setOpenaiModel(e.target.value)}
                placeholder="gpt-4o"
                className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent"
              />
            </Field>
          </div>
        </details>

        <details className="rounded-card border border-line-0 bg-bg-2 p-2" open={provider === "ollama"}>
          <summary className="cursor-pointer text-xs font-medium text-ink-1">
            Ollama (local)
          </summary>
          <div className="mt-2 flex flex-col gap-3">
            <Field label="Ollama base URL" hint="e.g. http://localhost:11434">
              <input
                value={ollamaUrl}
                onChange={(e) => setOllamaUrl(e.target.value)}
                placeholder="http://localhost:11434"
                className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent"
              />
            </Field>
            <Field label="Ollama model" hint="requires tool support (llama3.1+)">
              <input
                value={ollamaModel}
                onChange={(e) => setOllamaModel(e.target.value)}
                placeholder="llama3.1"
                className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent"
              />
            </Field>
          </div>
        </details>

        <div className="rounded-card border border-line-0 bg-bg-2 p-3">
          <div className="mb-2">
            <span className="micro-label">Integrations</span>
            <p className="mt-1 text-[11px] leading-relaxed text-ink-2">
              Connect stock providers to search & import footage, photos, and
              sound effects from the Assets → Stock tab. Leave a field blank to
              keep the existing key.
            </p>
          </div>
          <div className="flex flex-col gap-3">
            <Field
              label="Pexels API key"
              hint={
                stock?.hasPexelsKey
                  ? `Stored: ${stock.pexelsKeyMasked}`
                  : stock?.hasEnvPexels
                    ? "Using PEXELS_API_KEY (env)"
                    : "Video + photo"
              }
            >
              <input
                type="password"
                value={pexelsKey}
                onChange={(e) => setPexelsKey(e.target.value)}
                placeholder="pexels key…"
                className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent"
              />
            </Field>
            <Field
              label="Freesound API key"
              hint={
                stock?.hasFreesoundKey
                  ? `Stored: ${stock.freesoundKeyMasked}`
                  : stock?.hasEnvFreesound
                    ? "Using FREESOUND_API_KEY (env)"
                    : "Sound effects / SFX"
              }
            >
              <input
                type="password"
                value={freesoundKey}
                onChange={(e) => setFreesoundKey(e.target.value)}
                placeholder="freesound token…"
                className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent"
              />
            </Field>
          </div>
        </div>

        <div className="rounded-card border border-line-0 bg-bg-2 p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="micro-label">
              Trend scout
            </span>
            <label className="flex items-center gap-1.5 text-[11px] text-ink-1">
              <input
                type="checkbox"
                checked={trendEnabled}
                onChange={(e) => setTrendEnabled(e.target.checked)}
                className="h-3.5 w-3.5 accent-accent"
              />
              Enabled
            </label>
          </div>
          <p className="mb-2 text-[11px] leading-relaxed text-ink-2">
            Periodically discovers currently-viral short-form formats and adds
            them to the Trending tab in Graphics. Needs an Anthropic API key.
            {trend?.lastRun
              ? ` Last run ${new Date(trend.lastRun).toLocaleDateString()}.`
              : " Never run yet."}
          </p>
          <Field label="Check interval (days)" hint="how often to auto-scout">
            <input
              type="number"
              min={1}
              value={trendInterval}
              onChange={(e) => setTrendInterval(e.target.value)}
              className="w-24 rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-sm text-ink-0 outline-none focus:border-accent tabular-nums font-mono"
            />
          </Field>
        </div>

        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={() => void save()} disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <span className="micro-label">
          {label}
        </span>
        {hint && <span className="text-[11px] text-ink-2">{hint}</span>}
      </div>
      {children}
    </div>
  );
}
