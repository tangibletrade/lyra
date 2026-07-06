import { getClient } from "../db/client.js";
import { ensureAuthTables } from "./store.js";

/**
 * Admin-side user operations kept separate from the hot-path store so the
 * signup rollback (delete a just-created user when the invite turns out to be
 * bad) and CLI scripts can reach them without widening the public store API.
 */

/** Hard-delete a user and their sessions. Used to roll back a failed signup. */
export async function deleteUserHard(userId: string): Promise<void> {
  await ensureAuthTables();
  const db = getClient();
  await db.batch(
    [
      { sql: `DELETE FROM sessions WHERE user_id = ?`, args: [userId] },
      { sql: `DELETE FROM users WHERE id = ?`, args: [userId] },
    ],
    "write",
  );
}
