"use client";
import * as React from "react";
import { toast } from "sonner";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { chatApi, type ChatSettingsResponse } from "@/lib/chat-client";
import { trendsApi, type TrendStatus } from "@/lib/trends-client";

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
  const [apiKey, setApiKey] = React.useState("");
  const [model, setModel] = React.useState("");
  const [ollamaUrl, setOllamaUrl] = React.useState("");
  const [ollamaModel, setOllamaModel] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  // Wave 9I: trend-scout settings.
  const [trend, setTrend] = React.useState<TrendStatus | null>(null);
  const [trendEnabled, setTrendEnabled] = React.useState(true);
  const [trendInterval, setTrendInterval] = React.useState("7");

  React.useEffect(() => {
    if (!open) return;
    chatApi
      .getSettings()
      .then((s) => {
        setSettings(s);
        setModel(s.model ?? "");
        setOllamaUrl(s.ollamaBaseUrl ?? "");
        setOllamaModel(s.ollamaModel ?? "");
        setApiKey("");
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
  }, [open]);

  const save = async () => {
    setSaving(true);
    try {
      const body: Record<string, string> = { model };
      if (apiKey.trim()) body.apiKey = apiKey.trim();
      body.ollamaBaseUrl = ollamaUrl.trim();
      body.ollamaModel = ollamaModel.trim();
      const res = await chatApi.saveSettings(body);
      setSettings(res);
      setApiKey("");
      // Persist trend-scout settings too (best-effort; don't block chat save).
      const days = Number(trendInterval);
      await trendsApi
        .saveSettings({
          enabled: trendEnabled,
          intervalDays: Number.isFinite(days) && days > 0 ? Math.round(days) : 7,
        })
        .catch(() => {});
      toast.success("Chat settings saved");
      onSaved?.(res);
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const keyStatus = settings?.hasApiKey
    ? `Stored key: ${settings.apiKeyMasked}`
    : settings?.hasEnvKey
      ? "Using ANTHROPIC_API_KEY from the environment"
      : "No API key set";

  return (
    <Dialog open={open} onClose={onClose} title="Chat settings" className="max-w-lg">
      <div className="flex flex-col gap-4">
        <p className="text-xs leading-relaxed text-zinc-400">
          Bring your own key. The key is stored locally on this self-hosted
          engine and is never sent anywhere but Anthropic. Leave the field blank
          to keep the existing key.
        </p>

        <Field label="Anthropic API key" hint={keyStatus}>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="sk-ant-…"
            className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100 outline-none focus:border-violet-500"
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
            className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100 outline-none focus:border-violet-500"
          />
        </Field>

        <details className="rounded border border-zinc-800 bg-zinc-900/60 p-2">
          <summary className="cursor-pointer text-xs font-medium text-zinc-400">
            Ollama fallback (optional)
          </summary>
          <div className="mt-2 flex flex-col gap-3">
            <Field label="Ollama base URL" hint="e.g. http://localhost:11434">
              <input
                value={ollamaUrl}
                onChange={(e) => setOllamaUrl(e.target.value)}
                placeholder="http://localhost:11434"
                className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100 outline-none focus:border-violet-500"
              />
            </Field>
            <Field label="Ollama model" hint="requires tool support (llama3.1+)">
              <input
                value={ollamaModel}
                onChange={(e) => setOllamaModel(e.target.value)}
                placeholder="llama3.1"
                className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100 outline-none focus:border-violet-500"
              />
            </Field>
          </div>
        </details>

        <div className="rounded border border-zinc-800 bg-zinc-900/60 p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
              Trend scout
            </span>
            <label className="flex items-center gap-1.5 text-[11px] text-zinc-400">
              <input
                type="checkbox"
                checked={trendEnabled}
                onChange={(e) => setTrendEnabled(e.target.checked)}
                className="h-3.5 w-3.5 accent-orange-500"
              />
              Enabled
            </label>
          </div>
          <p className="mb-2 text-[11px] leading-relaxed text-zinc-500">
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
              className="w-24 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100 outline-none focus:border-violet-500"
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
        <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
          {label}
        </span>
        {hint && <span className="text-[10px] text-zinc-600">{hint}</span>}
      </div>
      {children}
    </div>
  );
}
