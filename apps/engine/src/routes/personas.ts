import { Hono } from "hono";
import {
  listPersonas,
  getPersona,
  createPersona,
  updatePersona,
  duplicatePersona,
  deletePersona,
  type NewPersona,
  type PersonaPatch,
} from "../personas/store.js";
import { learnPersonaStyle, LearnPersonaError } from "../personas/learn.js";

/**
 * Wave 17 — persona ("mode") CRUD REST. Mounted at /api/personas.
 * Mirrors the engine error convention: { error: { code, message } }.
 */

export const personasRoute = new Hono();

/* --------------------------------- list ----------------------------------- */

personasRoute.get("/personas", async (c) => {
  const personas = await listPersonas();
  return c.json({ personas });
});

personasRoute.get("/personas/:id", async (c) => {
  const persona = await getPersona(c.req.param("id"));
  if (!persona) {
    return c.json({ error: { code: "NOT_FOUND", message: "Persona not found" } }, 404);
  }
  return c.json({ persona });
});

/* -------------------------------- create ---------------------------------- */

personasRoute.post("/personas", async (c) => {
  let body: Partial<NewPersona> = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (typeof body.name !== "string" || !body.name.trim()) {
    return c.json({ error: { code: "INVALID_ARGS", message: "name is required" } }, 400);
  }
  if (typeof body.tonePrompt !== "string" || !body.tonePrompt.trim()) {
    return c.json({ error: { code: "INVALID_ARGS", message: "tonePrompt is required" } }, 400);
  }
  const persona = await createPersona(body as NewPersona);
  return c.json({ persona }, 201);
});

/* -------------------------------- update ---------------------------------- */

personasRoute.patch("/personas/:id", async (c) => {
  const id = c.req.param("id");
  let body: PersonaPatch = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  const persona = await updatePersona(id, body);
  if (!persona) {
    return c.json({ error: { code: "NOT_FOUND", message: "Persona not found" } }, 404);
  }
  return c.json({ persona });
});

/* ---------------------------------- learn ---------------------------------- */

personasRoute.post("/personas/:id/learn", async (c) => {
  const id = c.req.param("id");
  let body: { projectIds?: string[]; apply?: boolean; limit?: number } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    // Empty/absent body is fine — learn from the default sample.
  }
  try {
    const result = await learnPersonaStyle(id, {
      projectIds: body.projectIds,
      apply: body.apply,
      limit: body.limit,
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof LearnPersonaError) {
      const status = err.code === "NOT_FOUND" ? 404 : 422;
      return c.json({ error: { code: err.code, message: err.message } }, status as 404);
    }
    throw err;
  }
});

/* ------------------------------ duplicate --------------------------------- */

personasRoute.post("/personas/:id/duplicate", async (c) => {
  const persona = await duplicatePersona(c.req.param("id"));
  if (!persona) {
    return c.json({ error: { code: "NOT_FOUND", message: "Persona not found" } }, 404);
  }
  return c.json({ persona }, 201);
});

/* -------------------------------- delete ---------------------------------- */

personasRoute.delete("/personas/:id", async (c) => {
  const result = await deletePersona(c.req.param("id"));
  if (result === "not_found") {
    return c.json({ error: { code: "NOT_FOUND", message: "Persona not found" } }, 404);
  }
  if (result === "builtin") {
    return c.json(
      { error: { code: "BUILTIN_PROTECTED", message: "Built-in personas cannot be deleted (edit or duplicate instead)." } },
      422,
    );
  }
  return c.json({ ok: true });
});
