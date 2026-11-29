import type { ActorType } from '../generated/prisma/enums.js';

/** Who performed an action. Every audit entry and status event records one. */
export interface Actor {
  type: ActorType;
  /** User id for STAFF and CUSTOMER; null for SYSTEM, COURIER and GATEWAY. */
  id: string | null;
}

export const SYSTEM_ACTOR: Actor = { type: 'SYSTEM', id: null };

export function staffActor(userId: string): Actor {
  return { type: 'STAFF', id: userId };
}
