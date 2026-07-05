import { getProject } from "../db/repo.js";
import { getPersona, personaPromptBlock } from "./store.js";

/**
 * Wave 17 — persona prompt injection helper shared by the chat system prompt
 * (config.ts) and the MCP getAgentOverview tool (tools.ts). Given a project id,
 * returns the persona guidance block when the project has an active persona, or
 * "" otherwise. Never throws — a missing project/persona just yields "".
 */
export async function personaBlockForProject(
  projectId: string | null | undefined,
): Promise<string> {
  if (!projectId) return "";
  try {
    const row = await getProject(projectId);
    const personaId = (row?.project as { personaId?: string } | undefined)?.personaId;
    if (!personaId) return "";
    const persona = await getPersona(personaId);
    if (!persona) return "";
    return personaPromptBlock(persona);
  } catch {
    return "";
  }
}
