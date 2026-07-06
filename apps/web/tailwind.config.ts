import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: ["class"],
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./lib/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        // --- Ground steps ---
        "bg-0": "var(--bg-0)",
        "bg-1": "var(--bg-1)",
        "bg-2": "var(--bg-2)",
        "bg-3": "var(--bg-3)",
        "bg-4": "var(--bg-4)",
        "bg-float": "var(--bg-float)",
        // Semantic aliases for panels/cards/inputs
        panel: "var(--bg-1)",
        raised: "var(--bg-2)",
        "raised-hover": "var(--bg-3)",
        float: "var(--bg-float)",

        // --- Hairlines ---
        "line-0": "var(--line-0)",
        "line-1": "var(--line-1)",
        "hi-edge": "var(--hi-edge)",
        hairline: "var(--line-0)",

        // --- Ink ---
        "ink-0": "var(--ink-0)",
        "ink-1": "var(--ink-1)",
        "ink-2": "var(--ink-2)",
        "ink-strong": "var(--ink-0)",
        "ink-muted": "var(--ink-2)",

        // --- Accent (phosphor) ---
        accent: {
          DEFAULT: "var(--accent)",
          ink: "var(--accent-ink)",
          dim: "var(--accent-dim)",
          soft: "var(--accent-soft)",
          strong: "var(--accent-strong)",
          foreground: "var(--accent-ink)",
        },

        // --- AI presence (Claude) ---
        ai: {
          DEFAULT: "var(--ai)",
          dim: "var(--ai-dim)",
          soft: "var(--ai-soft)",
        },

        // --- Semantic ---
        danger: "var(--danger)",
        warn: "var(--warn)",
        info: "var(--info)",
        sel: "var(--sel)",

        // --- shadcn/ui bridge ---
        border: "var(--border)",
        input: "var(--input)",
        ring: "var(--ring)",
        background: "var(--bg-0)",
        foreground: "var(--ink-0)",
        primary: {
          DEFAULT: "var(--accent)",
          foreground: "var(--accent-ink)",
        },
        secondary: {
          DEFAULT: "var(--bg-2)",
          foreground: "var(--ink-0)",
        },
        muted: {
          DEFAULT: "var(--bg-2)",
          foreground: "var(--ink-2)",
        },
        destructive: {
          DEFAULT: "var(--danger)",
          foreground: "var(--ink-0)",
        },
        card: {
          DEFAULT: "var(--bg-1)",
          foreground: "var(--ink-0)",
        },
        popover: {
          DEFAULT: "var(--bg-1)",
          foreground: "var(--ink-0)",
        },
      },
      fontFamily: {
        sans: ["var(--font-ui)"],
        mono: ["var(--font-mono)"],
      },
      fontSize: {
        micro: ["11px", { lineHeight: "1.3", letterSpacing: "0.06em" }],
        ui: ["13.5px", { lineHeight: "1.5" }],
        "ui-lg": ["15px", { lineHeight: "1.5" }],
      },
      borderRadius: {
        control: "var(--r-control)",
        card: "var(--r-card)",
        modal: "var(--r-modal)",
        clip: "var(--r-clip)",
        // shadcn bridge
        lg: "var(--r-card)",
        md: "var(--r-control)",
        sm: "var(--r-control)",
      },
      boxShadow: {
        float: "var(--shadow-float)",
        raise: "var(--shadow-raise)",
        panel: "var(--shadow-panel)",
      },
      transitionTimingFunction: {
        ease: "var(--ease)",
      },
    },
  },
  plugins: [],
};

export default config;
