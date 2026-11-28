import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEMO_PASSWORD, DEMO_USER_KEYS, DEMO_USERS } from '../prisma/demo-data.js';
import {
  dayAfter,
  expectedSummary,
  refusalFor,
  rolesOf,
  runSeed,
  SeedRefused,
  seedDemoData,
  summaryMessage,
} from '../prisma/seed.js';
import { buildTestApp, client, registerUser, resetDb } from './helpers.js';

let app: FastifyInstance;

/** The day the seed "runs" in these tests: due dates count from it. */
const TODAY = new Date('2026-12-01T18:30:00Z');

interface Named {
  id: string;
  name: string;
}

beforeAll(async () => {
  app = await buildTestApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb(app);
});

/** Logs in as a demo user, with the published password, the way the README says to. */
async function logIn(email: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: DEMO_PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  return client(app, res.json<{ accessToken: string }>().accessToken);
}

/** Logged in as Alice, the URL of one of her workspaces, found by name like a client would. */
async function workspaceOfAlice(name: string) {
  const alice = await logIn(DEMO_USERS.alice.email);
  const workspaces = (await alice.get('/workspaces')).json<{ data: Named[] }>().data;
  const workspace = workspaces.find((candidate) => candidate.name === name);
  if (workspace === undefined) throw new Error(`Alice has no workspace ${name}`);
  return { alice, url: `/workspaces/${workspace.id}` };
}

/** Logged in as Alice, the URL of a project in one of her workspaces. */
async function projectOfAlice(workspace: string, project: string) {
  const { alice, url } = await workspaceOfAlice(workspace);
  const projects = (await alice.get(`${url}/projects`)).json<{ data: Named[] }>().data;
  const found = projects.find((candidate) => candidate.name === project);
  if (found === undefined) throw new Error(`${workspace} has no project ${project}`);
  return { alice, url: `${url}/projects/${found.id}` };
}

describe('the seed', () => {
  it('fills an empty database with exactly what demo-data.ts describes', async () => {
    const summary = await seedDemoData(app, TODAY);
    expect(summary).toEqual(expectedSummary());
    // The numbers the README quotes.
    expect(summary).toEqual({
      users: 4,
      workspaces: 2,
      projects: 4,
      tasks: 42,
      pendingInvitations: 1,
    });
  });

  it('gives each demo user the published password, and their roles', async () => {
    await seedDemoData(app, TODAY);
    for (const user of DEMO_USER_KEYS) {
      const api = await logIn(DEMO_USERS[user].email);
      const workspaces = (await api.get('/workspaces')).json<{
        data: { name: string; role: string }[];
      }>().data;
      const roles = workspaces.map(({ name, role }) => `${role.toLowerCase()} of ${name}`);
      // Compared as sets: the order of the list doesn't matter here.
      expect(new Set(roles)).toEqual(new Set(rolesOf(user).split(', ')));
    }
    expect(rolesOf('alice')).toBe('owner of Acme Inc., member of Wilson Design');
    expect(rolesOf('bob')).toBe('admin of Acme Inc.');
  });

  it("keeps each workspace to its members: for Dave, Acme doesn't exist", async () => {
    await seedDemoData(app, TODAY);
    const { url } = await workspaceOfAlice('Acme Inc.');
    const dave = await logIn(DEMO_USERS.dave.email);
    expect((await dave.get(`${url}/projects`)).statusCode).toBe(404);
  });

  it('makes one project with more than one page of tasks', async () => {
    await seedDemoData(app, TODAY);
    const { alice, url } = await projectOfAlice('Acme Inc.', 'Website relaunch');
    const first = (await alice.get(`${url}/tasks`)).json<{ data: unknown[]; nextCursor: string }>();
    expect(first.data).toHaveLength(20);
    expect(first.nextCursor).not.toBeNull();
    const rest = await alice.get(`${url}/tasks?cursor=${encodeURIComponent(first.nextCursor)}`);
    expect(rest.json<{ data: unknown[]; nextCursor: null }>()).toMatchObject({ nextCursor: null });
    expect(rest.json<{ data: unknown[] }>().data).toHaveLength(5);
  });

  it('counts due dates from the day it runs: overdue, soon, and none', async () => {
    await seedDemoData(app, TODAY);
    const { alice, url } = await projectOfAlice('Acme Inc.', 'Website relaunch');
    // Not done, and due before today: the two overdue tasks of demo-data.ts.
    const overdue = await alice.get(
      `${url}/tasks?status=TODO,IN_PROGRESS&dueTo=${dayAfter(TODAY, -1)}&sort=dueDate&order=asc`,
    );
    const tasks = overdue.json<{ data: { title: string; dueDate: string }[] }>().data;
    expect(tasks).toEqual([
      expect.objectContaining({ title: 'Write the home page copy', dueDate: '2026-11-29' }),
      expect.objectContaining({
        title: 'Review the legal pages with a lawyer',
        dueDate: '2026-11-30',
      }),
    ]);
    const all = (await alice.get(`${url}/tasks?limit=100`)).json<{
      data: { dueDate: string | null; assigneeId: string | null }[];
    }>().data;
    expect(all.filter((task) => task.dueDate === null)).toHaveLength(1);
    expect(all.filter((task) => task.assigneeId === null)).toHaveLength(4);
  });

  it('creates each task as its assignee: Carol may delete hers, not the others', async () => {
    await seedDemoData(app, TODAY);
    const { url } = await projectOfAlice('Acme Inc.', 'Customer onboarding');
    const carol = await logIn(DEMO_USERS.carol.email);
    const tasks = (await carol.get(`${url}/tasks?sort=createdAt&order=asc`)).json<{
      data: { id: string; title: string }[];
    }>().data;
    const byTitle = (title: string) => tasks.find((task) => task.title === title)?.id ?? '';
    // Hers (she's its assignee), and one nobody is assigned to (so Alice, who created the project, made it).
    expect(
      (await carol.delete(`${url}/tasks/${byTitle('Write the welcome email')}`)).statusCode,
    ).toBe(204);
    const notHers = await carol.delete(`${url}/tasks/${byTitle('Write the help center articles')}`);
    expect(notHers.statusCode).toBe(403);
  });

  it('leaves an invitation pending for someone without an account', async () => {
    await seedDemoData(app, TODAY);
    const { alice, url } = await workspaceOfAlice('Acme Inc.');
    const invitations = await alice.get(`${url}/invitations`);
    expect(invitations.json<{ data: { email: string; role: string }[] }>().data).toEqual([
      expect.objectContaining({ email: 'erin@example.com', role: 'MEMBER' }),
    ]);
  });

  it('refuses a database that already has users, and changes nothing', async () => {
    await registerUser(app);
    await expect(seedDemoData(app, TODAY)).rejects.toThrow(SeedRefused);
    await expect(seedDemoData(app, TODAY)).rejects.toThrow(/already has 1 user\./);
    expect(await app.prisma.user.count()).toBe(1);
    expect(await app.prisma.workspace.count()).toBe(0);
  });

  it('refuses to run in production', async () => {
    expect(refusalFor({ NODE_ENV: 'production' })).toMatch(/NODE_ENV is production/);
    expect(refusalFor({ NODE_ENV: 'development' })).toBeNull();
    expect(refusalFor({ NODE_ENV: 'test' })).toBeNull();
    const result = await runSeed({ ...process.env, NODE_ENV: 'production' }, TODAY);
    expect(result).toEqual({ code: 1, message: expect.stringMatching(/NODE_ENV is production/) });
    expect(await app.prisma.user.count()).toBe(0);
  });

  it('runs like the command: exit code 0 and a summary, then 1 and why', async () => {
    const first = await runSeed(process.env, TODAY);
    expect(first).toEqual({ code: 0, message: summaryMessage(expectedSummary()) });
    expect(first.message).toContain(
      'Demo data loaded: 4 users, 2 workspaces, 4 projects, 42 tasks and 1 pending invitation.',
    );
    expect(first.message).toContain(`password "${DEMO_PASSWORD}"`);
    const again = await runSeed(process.env, TODAY);
    expect(again).toEqual({ code: 1, message: expect.stringContaining('already has 4 users.') });
  });

  it('says to run the migrations first when the tables are missing', async () => {
    const url = new URL(process.env['DATABASE_URL'] ?? '');
    const name = `${url.pathname.slice(1)}_seed_empty`;
    expect(name).toMatch(/^\w+$/);
    await app.prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}"`);
    await app.prisma.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    try {
      url.pathname = `/${name}`;
      const result = await runSeed({ ...process.env, DATABASE_URL: url.toString() }, TODAY);
      expect(result).toEqual({ code: 1, message: expect.stringContaining('npm run db:migrate') });
    } finally {
      await app.prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  });

  it('stops at the first request the API refuses, and says what is left', async () => {
    // A quota smaller than the demo data: the 11th task of "Website relaunch" is refused.
    const result = await runSeed({ ...process.env, MAX_TASKS_PER_PROJECT: '10' }, TODAY);
    expect(result.code).toBe(1);
    expect(result.message).toMatch(/^Seeding stopped: POST \/workspaces\/\S+\/tasks answered 409:/);
    expect(result.message).toContain('LIMIT_REACHED');
    expect(result.message).toContain('part of the demo data');
    expect(await app.prisma.task.count()).toBe(10);
  });

  it('lets any other error through, as it is', async () => {
    const url = new URL(process.env['DATABASE_URL'] ?? '');
    url.pathname = '/no_such_database';
    await expect(runSeed({ ...process.env, DATABASE_URL: url.toString() }, TODAY)).rejects.toThrow(
      /no_such_database/,
    );
  });
});

describe('dayAfter()', () => {
  it('counts whole days in UTC, whatever the time of day', () => {
    expect(dayAfter(new Date('2026-12-01T00:00:00Z'), 0)).toBe('2026-12-01');
    expect(dayAfter(new Date('2026-12-01T23:59:59Z'), 0)).toBe('2026-12-01');
    expect(dayAfter(TODAY, -2)).toBe('2026-11-29');
    expect(dayAfter(TODAY, 31)).toBe('2027-01-01');
  });
});
