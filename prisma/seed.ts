import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { buildApp } from '../src/app.js';
import { loadEnv, type Env } from '../src/config/env.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { isoFromDate } from '../src/lib/dates.js';
import { invariant } from '../src/lib/invariant.js';
import { pending } from '../src/modules/invitations/invitations.service.js';
import {
  DEMO_PASSWORD,
  DEMO_USER_KEYS,
  DEMO_USERS,
  DEMO_WORKSPACES,
  type DemoProject,
  type DemoTask,
  type DemoUser,
  type DemoWorkspace,
} from './demo-data.js';

/**
 * `npm run db:seed`: fills an empty database with the demo data of
 * prisma/demo-data.ts, so there is something to look at in /docs right away.
 *
 * It doesn't write to the tables itself: it builds the app and sends the
 * same requests a client would (with app.inject, so no server or port is
 * needed). Passwords are hashed, invitations are accepted, assignees must be
 * members: every rule the API enforces applies to the demo data too, and a
 * change to those rules can't leave the demo data behind.
 *
 * Two guards, because every demo account has the same, published password:
 * it refuses to run in production, and it only fills a database that has no
 * users yet. It never deletes anything: to start over, empty the database
 * (START_OVER says how) and seed again.
 */

/** The seed won't run, and has written nothing. The message says why and what to do. */
export class SeedRefused extends Error {
  override readonly name = 'SeedRefused';
}

/** The API refused one of the seed's requests: the data before it is in the database. */
export class SeedStopped extends Error {
  override readonly name = 'SeedStopped';
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** How to start over, locally and with Docker (README.md, "Try it"): both empty the database. */
const START_OVER = [
  'To start over, empty the database (this deletes everything in it), then seed again:',
  '  locally:     npx prisma migrate reset',
  '  with Docker: docker compose down -v, then docker compose up --build -d',
].join('\n');

/** The day `days` days after `today`, as "2026-12-31", counted in UTC like every date of the API. */
export function dayAfter(today: Date, days: number): string {
  const midnight = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return isoFromDate(new Date(midnight + days * DAY_MS));
}

/** "1 user", "42 tasks". */
function count(n: number, noun: string): string {
  return `${String(n)} ${noun}${n === 1 ? '' : 's'}`;
}

/** A signed-up demo user: their id, and a way to send requests as them. */
interface Session {
  id: string;
  post: (url: string, body: object) => Promise<unknown>;
}

type Sessions = Record<DemoUser, Session>;

const Created = z.object({ id: z.uuid() });
const SignedUp = z.object({ user: Created, accessToken: z.string() });
const Invited = z.object({ token: z.string() });

/**
 * Sends one request and checks that it succeeded (Power of Ten rule 7: check
 * every return value). Every request the seed sends must succeed, so the
 * first one that doesn't stops it, with the API's own answer.
 */
async function post(app: FastifyInstance, url: string, body: object, token?: string) {
  const headers = token === undefined ? {} : { authorization: `Bearer ${token}` };
  const res = await app.inject({ method: 'POST', url, headers, payload: body });
  if (res.statusCode !== 200 && res.statusCode !== 201) {
    throw new SeedStopped(
      `Seeding stopped: POST ${url} answered ${String(res.statusCode)}: ${res.body}\n` +
        `The database now has part of the demo data. ${START_OVER}`,
    );
  }
  return res.json<unknown>();
}

async function signUp(app: FastifyInstance, user: DemoUser): Promise<Session> {
  const body = { ...DEMO_USERS[user], password: DEMO_PASSWORD };
  const { user: created, accessToken } = SignedUp.parse(await post(app, '/auth/register', body));
  return { id: created.id, post: (url, data) => post(app, url, data, accessToken) };
}

async function signUpEveryone(app: FastifyInstance): Promise<Sessions> {
  // One at a time, in a fixed order, so every run creates the same data the same way.
  const sessions: Partial<Sessions> = {};
  for (const user of DEMO_USER_KEYS) sessions[user] = await signUp(app, user);
  const { alice, bob, carol, dave } = sessions;
  invariant(
    alice !== undefined && bob !== undefined && carol !== undefined && dave !== undefined,
    'every demo user signed up',
  );
  return { alice, bob, carol, dave };
}

/** Creates the workspace; each member then joins it the way a real one would: invited, then accepted. */
async function createWorkspace(sessions: Sessions, workspace: DemoWorkspace): Promise<string> {
  const owner = sessions[workspace.owner];
  const { id } = Created.parse(await owner.post('/workspaces', { name: workspace.name }));
  const invitations = `/workspaces/${id}/invitations`;
  for (const { user, role } of workspace.members) {
    const sent = await owner.post(invitations, { email: DEMO_USERS[user].email, role });
    await sessions[user].post('/invitations/accept', { token: Invited.parse(sent).token });
  }
  for (const { email, role, invitedBy } of workspace.pending) {
    await sessions[invitedBy].post(invitations, { email, role });
  }
  return id;
}

/** The body that creates one task. `today` turns its days into due dates. */
function taskBody(sessions: Sessions, task: DemoTask, today: Date) {
  return {
    title: task.title,
    status: task.status,
    priority: task.priority,
    dueDate: task.dueInDays === null ? null : dayAfter(today, task.dueInDays),
    assigneeId: task.assignee === null ? null : sessions[task.assignee].id,
  };
}

async function createProject(
  sessions: Sessions,
  workspaceId: string,
  project: DemoProject,
  today: Date,
) {
  const projects = `/workspaces/${workspaceId}/projects`;
  const created = await sessions[project.createdBy].post(projects, {
    name: project.name,
    description: project.description,
  });
  const tasks = `${projects}/${Created.parse(created).id}/tasks`;
  // One at a time, so the tasks are created in the order of demo-data.ts (and listed in it
  // with sort=createdAt&order=asc).
  for (const task of project.tasks) {
    // Created by its assignee (their own work), or by the project's creator if nobody is assigned.
    const creator = sessions[task.assignee ?? project.createdBy];
    await creator.post(tasks, taskBody(sessions, task, today));
  }
}

/** What the seed created, as counted in the database afterwards. */
export interface SeedSummary {
  users: number;
  workspaces: number;
  projects: number;
  tasks: number;
  pendingInvitations: number;
}

async function countEverything(app: FastifyInstance): Promise<SeedSummary> {
  const [users, workspaces, projects, tasks, pendingInvitations] = await Promise.all([
    app.prisma.user.count(),
    app.prisma.workspace.count(),
    app.prisma.project.count(),
    app.prisma.task.count(),
    app.prisma.invitation.count({ where: pending() }),
  ]);
  return { users, workspaces, projects, tasks, pendingInvitations };
}

/** What demo-data.ts says the seed must create. */
export function expectedSummary(): SeedSummary {
  const projects = DEMO_WORKSPACES.flatMap((workspace) => workspace.projects);
  return {
    users: DEMO_USER_KEYS.length,
    workspaces: DEMO_WORKSPACES.length,
    projects: projects.length,
    tasks: projects.reduce((sum, project) => sum + project.tasks.length, 0),
    pendingInvitations: DEMO_WORKSPACES.reduce((sum, ws) => sum + ws.pending.length, 0),
  };
}

async function refuseUnlessEmpty(app: FastifyInstance) {
  let users: number;
  try {
    users = await app.prisma.user.count();
  } catch (err) {
    // P2021: the table doesn't exist, because the migrations haven't run.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2021') {
      throw new SeedRefused('The database has no tables yet: run `npm run db:migrate` first.');
    }
    throw err;
  }
  if (users > 0) {
    throw new SeedRefused(
      `The database already has ${count(users, 'user')}. The seed only fills an empty database, ` +
        `so it never mixes demo accounts with real ones.\n${START_OVER}`,
    );
  }
}

/**
 * Loads the demo data into the app's database, which must have no users.
 * `today` is the day the due dates count from: the demo always has tasks
 * that are overdue, due soon and due later.
 */
export async function seedDemoData(app: FastifyInstance, today: Date): Promise<SeedSummary> {
  await refuseUnlessEmpty(app);
  const sessions = await signUpEveryone(app);
  for (const workspace of DEMO_WORKSPACES) {
    const workspaceId = await createWorkspace(sessions, workspace);
    for (const project of workspace.projects) {
      await createProject(sessions, workspaceId, project, today);
    }
  }
  // Power of Ten rule 5: the database must hold exactly what demo-data.ts describes.
  const summary = await countEverything(app);
  const expected = expectedSummary();
  invariant(
    JSON.stringify(summary) === JSON.stringify(expected),
    `seeded ${JSON.stringify(summary)}, expected ${JSON.stringify(expected)}`,
  );
  return summary;
}

/** Why the seed must not run with this configuration, or null if it may. */
export function refusalFor(env: Pick<Env, 'NODE_ENV'>): string | null {
  return env.NODE_ENV === 'production'
    ? 'Refusing to seed: NODE_ENV is production. Every demo account has the same, published password.'
    : null;
}

/** "owner of Acme Inc., member of Wilson Design": every workspace a demo user is in, with their role. */
export function rolesOf(user: DemoUser): string {
  const roles = DEMO_WORKSPACES.flatMap((workspace) => {
    if (workspace.owner === user) return [`owner of ${workspace.name}`];
    const membership = workspace.members.find((member) => member.user === user);
    return membership === undefined
      ? []
      : [`${membership.role.toLowerCase()} of ${workspace.name}`];
  });
  return roles.join(', ');
}

/** The message printed after a successful seed: what's there, and how to log in. */
export function summaryMessage(summary: SeedSummary): string {
  const lines = [
    `Demo data loaded: ${count(summary.users, 'user')}, ${count(summary.workspaces, 'workspace')}, ` +
      `${count(summary.projects, 'project')}, ${count(summary.tasks, 'task')} and ` +
      `${count(summary.pendingInvitations, 'pending invitation')}.`,
    `Log in with the password "${DEMO_PASSWORD}" as:`,
    ...DEMO_USER_KEYS.map((user) => `  ${DEMO_USERS[user].email.padEnd(20)}${rolesOf(user)}`),
    'Then open /docs on the running API: log in with POST /auth/login, and press Authorize.',
  ];
  return lines.join('\n');
}

/**
 * The whole command: checks, builds the app, seeds, closes. Returns the exit
 * code and the message to print, so the tests can run it like the command
 * line does. Anything unexpected (a bug, a database that can't be reached)
 * is thrown as it is, with its stack trace.
 */
export async function runSeed(
  source: NodeJS.ProcessEnv,
  today: Date,
): Promise<{ code: number; message: string }> {
  // About 60 requests: their log lines would bury the summary. Warnings and errors still show.
  const env = loadEnv({ ...source, LOG_LEVEL: 'warn' });
  const refusal = refusalFor(env);
  if (refusal !== null) return { code: 1, message: refusal };
  const app = await buildApp(env);
  try {
    return { code: 0, message: summaryMessage(await seedDemoData(app, today)) };
  } catch (err) {
    if (err instanceof SeedRefused || err instanceof SeedStopped) {
      return { code: 1, message: err.message };
    }
    throw err;
  } finally {
    await app.close();
  }
}

if (import.meta.main) {
  const { code, message } = await runSeed(process.env, new Date());
  (code === 0 ? process.stdout : process.stderr).write(`${message}\n`);
  process.exitCode = code;
}
