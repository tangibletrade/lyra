"use client";
import * as React from "react";
import { KeyRound, Plug, LogOut, ChevronDown } from "lucide-react";
import { useAuth } from "@/state/auth-context";
import { Dropdown, DropdownItem } from "@/components/ui/dropdown";
import { ChatSettingsDialog } from "@/components/chat/ChatSettingsDialog";
import { ConnectClaudeCloudDialog } from "@/components/auth/ConnectClaudeCloudDialog";

/**
 * Wave H3 — the signed-in user's menu (cloud only). Avatar/initials + name with
 * a dropdown to open per-user settings ("AI key"), the personal MCP connection
 * ("Connect Claude"), and log out. Renders nothing in local mode.
 */
function initialsOf(name: string, email: string): string {
  const src = (name || email || "?").trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return src.slice(0, 2).toUpperCase();
}

export function UserMenu() {
  const { cloud, user, logout } = useAuth();
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [connectOpen, setConnectOpen] = React.useState(false);

  // Local mode (or not signed in): no user chrome at all.
  if (!cloud || !user) return null;

  const label = user.displayName || user.email;

  return (
    <>
      <Dropdown
        align="right"
        trigger={
          <button
            className="flex h-9 items-center gap-2 rounded-control border border-line-1 bg-bg-2 pl-1 pr-2 text-[12.5px] font-medium text-ink-1 transition-colors hover:bg-bg-3 hover:text-ink-0"
            title={user.email}
          >
            <span className="flex h-7 w-7 items-center justify-center rounded-[6px] bg-accent-soft text-[11px] font-semibold text-accent">
              {initialsOf(user.displayName, user.email)}
            </span>
            <span className="max-w-[120px] truncate">{label}</span>
            <ChevronDown className="h-3.5 w-3.5 text-ink-2" />
          </button>
        }
      >
        {(close) => (
          <>
            <div className="border-b border-line-0 px-2.5 pb-2 pt-1">
              <div className="truncate text-[13px] font-medium text-ink-0">
                {user.displayName || "—"}
              </div>
              <div className="truncate text-[11px] text-ink-2">{user.email}</div>
            </div>
            <div className="pt-1">
              <DropdownItem
                onClick={() => {
                  close();
                  setSettingsOpen(true);
                }}
              >
                <KeyRound className="h-4 w-4" /> AI key & settings
              </DropdownItem>
              <DropdownItem
                onClick={() => {
                  close();
                  setConnectOpen(true);
                }}
              >
                <Plug className="h-4 w-4" /> Connect Claude
              </DropdownItem>
              <DropdownItem
                onClick={() => {
                  close();
                  void logout();
                }}
                className="text-danger hover:bg-danger/15 hover:text-danger"
              >
                <LogOut className="h-4 w-4" /> Log out
              </DropdownItem>
            </div>
          </>
        )}
      </Dropdown>

      <ChatSettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      />
      <ConnectClaudeCloudDialog
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
      />
    </>
  );
}
