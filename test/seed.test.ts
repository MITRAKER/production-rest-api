import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DEMO_PASSWORD,
  DEMO_USER_KEYS,
  DEMO_USERS,
  DEMO_WORKSPACES,
  type DemoUser,
} from '../prisma/demo-data.js';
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
import { loadEnv } from '../src/config/env.js';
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

  it('creates every task as demo-data.ts describes it, one at a time and in its order', async () => {
    await seedDemoData(app, TODAY);
    const users = await app.prisma.user.findMany({ select: { id: true, email: true } });
    const idOf = (user: DemoUser) =>
      users.find(({ email }) => email === DEMO_USERS[user].email)?.id;
    // Alice is in both workspaces, so she sees every project.
    for (const workspace of DEMO_WORKSPACES) {
      for (const project of workspace.projects) {
        const { alice, url } = await projectOfAlice(workspace.name, project.name);
        const res = await alice.get(`${url}/tasks?sort=createdAt&order=asc&limit=100`);
        const tasks = res.json<{ data: Record<string, unknown>[] }>().data;
        expect(
          tasks.map(({ title, status, priority, dueDate, assigneeId, createdById }) => {
            return { title, status, priority, dueDate, assigneeId, createdById };
          }),
          project.name,
        ).toEqual(
          project.tasks.map((task) => ({
            title: task.title,
            status: task.status,
            priority: task.priority,
            dueDate: task.dueInDays === null ? null : dayAfter(TODAY, task.dueInDays),
            assigneeId: task.assignee === null ? null : idOf(task.assignee),
            // Created by its assignee, or by the project's creator when nobody is assigned.
            createdById: idOf(task.assignee ?? project.createdBy),
          })),
        );
      }
    }
  });

  it('counts due dates from the day it runs: some tasks are always overdue, some due this week', async () => {
    await seedDemoData(app, TODAY);
    const { alice, url } = await projectOfAlice('Acme Inc.', 'Website relaunch');
    const notDone = `${url}/tasks?status=TODO,IN_PROGRESS&sort=dueDate&order=asc`;
    const titlesAndDates = async (query: string) =>
      (await alice.get(`${notDone}&${query}`))
        .json<{ data: { title: string; dueDate: string }[] }>()
        .data.map(({ title, dueDate }) => `${dueDate} ${title}`);
    // TODAY is 2026-12-01: due before it, and not done.
    expect(await titlesAndDates(`dueTo=${dayAfter(TODAY, -1)}`)).toEqual([
      '2026-11-29 Write the home page copy',
      '2026-11-30 Review the legal pages with a lawyer',
    ]);
    // Due in the next seven days.
    expect(
      await titlesAndDates(`dueFrom=${dayAfter(TODAY, 0)}&dueTo=${dayAfter(TODAY, 7)}`),
    ).toEqual(['2026-12-04 Write the pricing page copy', '2026-12-06 Build the page templates']);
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
    const bob = await app.prisma.user.findUniqueOrThrow({ where: { email: DEMO_USERS.bob.email } });
    expect(invitations.json<{ data: unknown[] }>().data).toEqual([
      expect.objectContaining({ email: 'erin@example.com', role: 'MEMBER', invitedById: bob.id }),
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
    // How to start over, both ways the README runs it.
    expect(again.message).toContain('npx prisma migrate reset');
    expect(again.message).toContain('docker compose down -v');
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
    expect(result.message).toContain('To start over');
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

describe('the README', () => {
  it('describes the demo data the seed creates: numbers, accounts, roles, password, invitation', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    const { users, workspaces, projects, tasks } = expectedSummary();
    expect(readme).toContain(
      `${String(users)} users, ${String(workspaces)} workspaces, ` +
        `${String(projects)} projects, ${String(tasks)} tasks`,
    );
    const websiteRelaunch = DEMO_WORKSPACES[0]?.projects[0];
    expect(readme).toContain(
      `"${String(websiteRelaunch?.name)}" has ${String(websiteRelaunch?.tasks.length)} tasks`,
    );
    expect(readme).toContain(`password \`${DEMO_PASSWORD}\``);
    // Erin's invitation lasts as long as any invitation, by default.
    const defaults = loadEnv({
      DATABASE_URL: 'postgresql://db/any',
      JWT_ACCESS_SECRET: 'x'.repeat(32),
    });
    expect(readme).toContain(
      `invitation expires ${String(defaults.INVITATION_TTL_DAYS)} days after the seed`,
    );
    // One row of the demo accounts table per user, with the roles the seed gives them.
    const lines = readme.split('\n');
    for (const user of DEMO_USER_KEYS) {
      const row = lines.find((line) => line.startsWith(`| \`${DEMO_USERS[user].email}\``));
      expect(row, DEMO_USERS[user].email).toContain(`| ${rolesOf(user)} `);
    }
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
