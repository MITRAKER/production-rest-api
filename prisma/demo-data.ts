import type { z } from 'zod';
import type { CreateInvitationBody } from '../src/modules/invitations/invitations.schemas.js';
import type { CreateTaskBody } from '../src/modules/tasks/tasks.schemas.js';

/**
 * The demo data that `npm run db:seed` loads: a small company, its team and
 * their work. prisma/seed.ts sends it through the API itself, so every rule
 * the API enforces applies to it too.
 *
 * Each part is here to show something:
 *
 * - Alice owns "Acme Inc.", Bob is an admin there and Carol a member: one
 *   user of each role, in one workspace.
 * - Dave owns another workspace, "Wilson Design", where Alice is a member: a
 *   user can belong to several workspaces, with a different role in each.
 *   Dave isn't in Acme, so for him Acme doesn't exist (404).
 * - Erin is invited to Acme but hasn't signed up yet: a pending invitation.
 *   Like any invitation, it expires (after 7 days, INVITATION_TTL_DAYS).
 * - "Website relaunch" has 25 tasks: more than one page (20 by default).
 * - The tasks cover every status and priority, due dates in the past, in the
 *   future and none, and tasks nobody is assigned to.
 * - Each task is created by the person it's assigned to (they added their own
 *   work), or by the project's creator when nobody is. So some tasks are
 *   Carol's, and she may delete those but not the others.
 */

/**
 * Every demo user's password. It's published in README.md, which is why the
 * seed refuses to run in production, and only fills an empty database.
 */
export const DEMO_PASSWORD = 'demo-password';

export const DEMO_USERS = {
  alice: { name: 'Alice Martin', email: 'alice@example.com' },
  bob: { name: 'Bob Chen', email: 'bob@example.com' },
  carol: { name: 'Carol Diaz', email: 'carol@example.com' },
  dave: { name: 'Dave Wilson', email: 'dave@example.com' },
} as const;

export type DemoUser = keyof typeof DEMO_USERS;

/** The demo users, in the order they sign up. */
export const DEMO_USER_KEYS: readonly DemoUser[] = ['alice', 'bob', 'carol', 'dave'];

/** A role an invitation can give: the API never gives OWNER by invitation. */
type InvitedRole = z.infer<typeof CreateInvitationBody>['role'];

export interface DemoTask {
  title: string;
  status: CreateTaskBody['status'];
  priority: CreateTaskBody['priority'];
  /** Days after the day the seed runs: -2 is two days ago, null is no due date. */
  dueInDays: number | null;
  assignee: DemoUser | null;
}

export interface DemoProject {
  name: string;
  description: string;
  /** An owner or admin of the workspace: only they may create projects. */
  createdBy: DemoUser;
  tasks: readonly DemoTask[];
}

export interface DemoWorkspace {
  name: string;
  owner: DemoUser;
  /** They join through the real invitation flow: invited by the owner, then accepted. */
  members: readonly { user: DemoUser; role: InvitedRole }[];
  /** Invitations nobody has accepted yet. */
  pending: readonly { email: string; role: InvitedRole; invitedBy: DemoUser }[];
  projects: readonly DemoProject[];
}

/** One task per row, which reads better than 42 objects: [title, status, priority, dueInDays, assignee]. */
type TaskRow = readonly [
  DemoTask['title'],
  DemoTask['status'],
  DemoTask['priority'],
  DemoTask['dueInDays'],
  DemoTask['assignee'],
];

function tasks(rows: readonly TaskRow[]): DemoTask[] {
  return rows.map(([title, status, priority, dueInDays, assignee]) => ({
    title,
    status,
    priority,
    dueInDays,
    assignee,
  }));
}

const WEBSITE_RELAUNCH: DemoProject = {
  name: 'Website relaunch',
  description: 'The new company website: clearer pricing, faster pages, live next month.',
  createdBy: 'alice',
  tasks: tasks([
    ['Interview five customers', 'DONE', 'HIGH', -40, 'carol'],
    ['Write the project brief', 'DONE', 'HIGH', -35, 'alice'],
    ['Audit the current pages and their traffic', 'DONE', 'MEDIUM', -30, 'bob'],
    ['Choose the content management system', 'DONE', 'HIGH', -25, 'bob'],
    ['Draft the new sitemap', 'DONE', 'MEDIUM', -21, 'carol'],
    ['Wireframe the home page', 'DONE', 'HIGH', -18, 'carol'],
    ['Wireframe the pricing page', 'DONE', 'MEDIUM', -15, 'carol'],
    ['Pick the typefaces and colors', 'DONE', 'LOW', -14, 'carol'],
    ['Write the home page copy', 'IN_PROGRESS', 'HIGH', -2, 'alice'],
    ['Review the legal pages with a lawyer', 'TODO', 'MEDIUM', -1, 'alice'],
    ['Write the pricing page copy', 'IN_PROGRESS', 'MEDIUM', 3, 'alice'],
    ['Build the page templates', 'IN_PROGRESS', 'HIGH', 5, 'bob'],
    ['Compress and resize the images', 'TODO', 'MEDIUM', 8, null],
    ['Add the cookie consent banner', 'TODO', 'MEDIUM', 9, 'bob'],
    ['Redirect the old URLs to the new pages', 'TODO', 'HIGH', 10, 'bob'],
    ['Check every page for accessibility', 'TODO', 'HIGH', 12, 'carol'],
    ['Set up analytics', 'TODO', 'MEDIUM', 14, 'bob'],
    ['Test on phones and tablets', 'TODO', 'HIGH', 15, 'carol'],
    ['Load-test the contact form', 'TODO', 'LOW', 16, null],
    ['Write the launch blog post', 'TODO', 'MEDIUM', 18, 'alice'],
    ['Plan the launch day checklist', 'TODO', 'HIGH', 19, 'alice'],
    ['Point the domain to the new host', 'TODO', 'HIGH', 21, 'bob'],
    ['Announce the launch to customers', 'TODO', 'MEDIUM', 21, 'alice'],
    ['Collect feedback a week after launch', 'TODO', 'LOW', 28, null],
    ['Translate the site into Spanish', 'TODO', 'LOW', null, null],
  ]),
};

const MOBILE_APP: DemoProject = {
  name: 'Mobile app',
  description: 'Version 1 of the iOS and Android app: see and update your tasks on the go.',
  createdBy: 'bob',
  tasks: tasks([
    ['List the features for version 1', 'DONE', 'HIGH', -20, 'alice'],
    ['Design the sign-in screens', 'DONE', 'MEDIUM', -10, 'carol'],
    ['Fix the crash when the screen rotates', 'IN_PROGRESS', 'HIGH', -1, 'bob'],
    ['Build the task list screen', 'IN_PROGRESS', 'HIGH', 4, 'bob'],
    ['Set up beta testing', 'TODO', 'MEDIUM', 12, null],
    ['Send a notification when a task is due', 'TODO', 'MEDIUM', 20, 'bob'],
    ['Write the app store description', 'TODO', 'LOW', 25, 'carol'],
    ['Work offline', 'TODO', 'LOW', null, null],
  ]),
};

const CUSTOMER_ONBOARDING: DemoProject = {
  name: 'Customer onboarding',
  description: 'Help new customers get set up in their first week.',
  createdBy: 'alice',
  tasks: tasks([
    ['Write the welcome email', 'DONE', 'MEDIUM', -7, 'carol'],
    ['Record a five-minute product tour', 'IN_PROGRESS', 'MEDIUM', 6, 'carol'],
    ['Add a setup checklist to the app', 'TODO', 'HIGH', 10, 'bob'],
    ['Write the help center articles', 'TODO', 'MEDIUM', 14, null],
    ['Plan the first customer webinar', 'TODO', 'LOW', null, 'alice'],
  ]),
};

const BRAND_REFRESH: DemoProject = {
  name: 'Brand refresh',
  description: 'A new logo and brand guidelines for a client.',
  createdBy: 'dave',
  tasks: tasks([
    ["Collect the client's brand assets", 'DONE', 'MEDIUM', -6, 'dave'],
    ['Sketch three logo directions', 'IN_PROGRESS', 'HIGH', 2, 'alice'],
    ['Present the logo options', 'TODO', 'HIGH', 9, 'dave'],
    ['Write the brand guidelines', 'TODO', 'MEDIUM', 20, null],
  ]),
};

export const DEMO_WORKSPACES: readonly DemoWorkspace[] = [
  {
    name: 'Acme Inc.',
    owner: 'alice',
    members: [
      { user: 'bob', role: 'ADMIN' },
      { user: 'carol', role: 'MEMBER' },
    ],
    pending: [{ email: 'erin@example.com', role: 'MEMBER', invitedBy: 'bob' }],
    projects: [WEBSITE_RELAUNCH, MOBILE_APP, CUSTOMER_ONBOARDING],
  },
  {
    name: 'Wilson Design',
    owner: 'dave',
    members: [{ user: 'alice', role: 'MEMBER' }],
    pending: [],
    projects: [BRAND_REFRESH],
  },
];
