import { cn } from "@/lib/utils";

export default function Home() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4">
      <h1 className={cn("text-6xl font-semibold tracking-tight")}>Lyra</h1>
      <p className="text-muted-foreground">Self-hosted AI video editor</p>
    </main>
  );
}
