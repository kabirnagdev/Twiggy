import type { Pool } from "pg";
import { authenticatedToken } from "./domain.ts";

// A short lease serializes turns across instances without reserving a database
// connection during MCP or model calls. A new generation fences late writers.
export function conversations(db: Pool, allowEvaluation = false) {
  return async (authorization: string) => {
    const token = await authenticatedToken(db, authorization, allowEvaluation);
    if (!token) return "unauthorized";
    const keys = [token.user_id, token.id];
    const {
      rows: [row],
    } = await db.query(
      `UPDATE api_tokens SET
         turn_generation=turn_generation+1,
         chat_state=CASE WHEN chat_until>now() AND turn_until IS NULL THEN chat_state ELSE '{}'::jsonb END,
         turn_until=now()+interval '2 minutes'
       WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL AND expires_at>now()
         AND (turn_until IS NULL OR turn_until<=now())
       RETURNING chat_state,turn_generation`,
      keys,
    );
    if (!row) return "busy";
    return {
      state: row.chat_state,
      async finish(state: object) {
        const saved = await db.query(
          `UPDATE api_tokens SET chat_state=$4::jsonb,chat_until=now()+interval '30 minutes',turn_until=NULL
           WHERE user_id=$1 AND id=$2 AND turn_generation=$3 AND turn_until>now()
             AND revoked_at IS NULL AND expires_at>now() RETURNING id`,
          [...keys, row.turn_generation, JSON.stringify(state)],
        );
        if (!saved.rows.length) throw Error("Turn expired");
      },
    };
  };
}
