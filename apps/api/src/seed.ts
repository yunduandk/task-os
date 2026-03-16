import * as dotenv from 'dotenv';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { and, eq, or } from 'drizzle-orm';

import { createDb } from './db/client.js';
import { sha256Hex } from './http/auth.js';
import {
  agentPrincipals,
  authTokens,
  lists,
  users,
  workspaceMembers,
  workspaces
} from './db/schema.js';

dotenv.config();

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  // eslint-disable-next-line no-console
  console.error('Missing DATABASE_URL');
  process.exit(1);
}

const { db, pool } = createDb(DATABASE_URL);

const WORKSPACE_NAME = process.env.SEED_WORKSPACE_NAME ?? 'Demo Workspace';
const USER_EMAIL = process.env.SEED_USER_EMAIL ?? 'demo@example.com';
const USER_NAME = process.env.SEED_USER_NAME ?? 'Demo User';
const AGENT_NAME = process.env.SEED_AGENT_NAME ?? 'demo-agent';

const now = new Date();

const ws =
  (await db.select().from(workspaces).where(eq(workspaces.name, WORKSPACE_NAME)).limit(1))[0] ??
  (
    await db
      .insert(workspaces)
      .values({ name: WORKSPACE_NAME, createdAt: now })
      .returning()
  )[0];

if (!ws) throw new Error('Failed to create workspace');

const user =
  (await db.select().from(users).where(eq(users.email, USER_EMAIL)).limit(1))[0] ??
  (
    await db
      .insert(users)
      .values({ email: USER_EMAIL, displayName: USER_NAME, createdAt: now })
      .returning()
  )[0];

if (!user) throw new Error('Failed to create user');

const member =
  (
    await db
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, ws.id), eq(workspaceMembers.userId, user.id)))
      .limit(1)
  )[0] ??
  (
    await db
      .insert(workspaceMembers)
      .values({ workspaceId: ws.id, userId: user.id, role: 'boss', createdAt: now })
      .returning()
  )[0];

if (!member) throw new Error('Failed to create member');

const inboxList =
  (
    await db
      .select()
      .from(lists)
      .where(and(eq(lists.workspaceId, ws.id), eq(lists.name, 'Inbox')))
      .limit(1)
  )[0] ??
  (
    await db
      .insert(lists)
      .values({ workspaceId: ws.id, name: 'Inbox', sortOrder: 0, createdAt: now, updatedAt: now })
      .returning()
  )[0];

if (!inboxList) throw new Error('Failed to create list');

const agent =
  (
    await db
      .select()
      .from(agentPrincipals)
      .where(and(eq(agentPrincipals.workspaceId, ws.id), eq(agentPrincipals.name, AGENT_NAME)))
      .limit(1)
  )[0] ??
  (
    await db
      .insert(agentPrincipals)
      .values({ workspaceId: ws.id, name: AGENT_NAME, createdAt: now })
      .returning()
  )[0];

if (!agent) throw new Error('Failed to create agent principal');

// Revoke old demo tokens and create new ones each run (so the seed output stays usable).
await db
  .update(authTokens)
  .set({ isRevoked: true, revokedAt: now })
  .where(
    and(
      eq(authTokens.workspaceId, ws.id),
      or(
        and(eq(authTokens.actorType, 'human'), eq(authTokens.actorId, user.id)),
        and(eq(authTokens.actorType, 'agent'), eq(authTokens.actorId, agent.id))
      )
    )
  );

const humanToken = `human_${randomUUID().replaceAll('-', '')}`;
const agentToken = `agent_${randomUUID().replaceAll('-', '')}`;

await db.insert(authTokens).values([
  {
    workspaceId: ws.id,
    actorType: 'human',
    actorId: user.id,
    tokenHash: sha256Hex(humanToken),
    scopes: ['read', 'write', 'approve']
  },
  {
    workspaceId: ws.id,
    actorType: 'agent',
    actorId: agent.id,
    tokenHash: sha256Hex(agentToken),
    scopes: ['read', 'write']
  }
]);

const here = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.join(here, '..', '.dev.tokens.json');
await fs.writeFile(
  outPath,
  JSON.stringify(
    {
      workspace: { id: ws.id, name: ws.name },
      user: { id: user.id, email: user.email, display_name: user.displayName },
      list: { id: inboxList.id, name: inboxList.name },
      tokens: {
        human: humanToken,
        agent: agentToken
      }
    },
    null,
    2
  ) + '\n',
  'utf8'
);

// eslint-disable-next-line no-console
console.log(`Seeded. Tokens written to ${outPath}`);

await pool.end();
