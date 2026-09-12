"use client";
import * as React from "react";

/**
 * Registers public/sw.js once the page is interactive. The worker exists for
 * the Android share target (see its header) — it caches nothing, so a stale
 * registration can never serve an old shell.
 */
export function RegisterServiceWorker() {
  React.useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    // Secure context only; localhost counts. A dev server over plain LAN http
    // simply gets no share target, which is the honest outcome.
    if (!window.isSecureContext) return;
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      /* no share target this session; nothing else depends on it */
    });
  }, []);
  return null;
}
