"use client";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { AuthProvider } from "@/state/auth-context";

export function Providers({ children }: { children: React.ReactNode }) {
  const [client] = React.useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 5000 },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <AuthProvider>{children}</AuthProvider>
      <Toaster
        theme="dark"
        position="bottom-right"
        toastOptions={{
          style: {
            background: "var(--bg-2)",
            border: "1px solid var(--line-1)",
            borderRadius: "var(--r-card)",
            color: "var(--ink-0)",
            fontFamily: "var(--font-ui)",
            fontSize: "12.5px",
            boxShadow: "var(--shadow-float)",
          },
          classNames: {
            description: "text-ink-1",
            actionButton: "!bg-accent !text-accent-ink",
            cancelButton: "!bg-bg-3 !text-ink-1",
          },
        }}
      />
    </QueryClientProvider>
  );
}
