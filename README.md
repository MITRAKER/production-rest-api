# Production REST API

[![CI](https://github.com/MITRAKER/production-rest-api/actions/workflows/ci.yml/badge.svg)](https://github.com/MITRAKER/production-rest-api/actions/workflows/ci.yml)
[![CodeQL](https://github.com/MITRAKER/production-rest-api/actions/workflows/codeql.yml/badge.svg)](https://github.com/MITRAKER/production-rest-api/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/MITRAKER/production-rest-api/badge)](https://scorecard.dev/viewer/?uri=github.com/MITRAKER/production-rest-api)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js 26 LTS](https://img.shields.io/badge/node-26%20LTS-339933?logo=nodedotjs&logoColor=white)](./.nvmrc)
[![TypeScript: strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](./tsconfig.json)
[![Code style: Prettier](https://img.shields.io/badge/code_style-prettier-ff69b4.svg)](./.prettierrc.json)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196.svg)](https://www.conventionalcommits.org/en/v1.0.0/)

A production-style REST API for a team task tracker, built with **TypeScript, Fastify and
PostgreSQL**. Users sign up, create workspaces, invite members with roles, and manage projects
and tasks. It runs with Docker Compose, loads demo data with one command, and serves
interactive documentation of every route at `/docs`.

> 📘 New to the code? Read [LEARNING.md](./LEARNING.md): it explains every step, the design
> decisions and the concepts behind them.

> **Why it's built this way:** [the story behind the build](#the-story-behind-the-build)
> covers the thinking, the tools I chose and the ones I passed on, and what I learned.

## What it shows

- **Permissions for teams.** Owner, admin and member roles in shared workspaces, with the
  minimum role for each action in [one table](./src/modules/workspaces/workspaces.policy.ts).
  Someone outside a workspace gets `404`, as if it didn't exist, and a member without the right
  role gets `403`.
- **Rules that hold when requests race.** A workspace can't lose its last owner or go over a
  quota, even when two requests arrive at the same instant. Transactions and PostgreSQL locks
  guard those rules, and their race tests were checked to fail without the locks.
- **Careful authentication.** argon2id password hashes, 15-minute access tokens, and refresh
  tokens that rotate on every use and are stored only as hashes: reusing an old one ends the
  session.
- **Pagination that doesn't slow down.** Keyset (cursor) pagination, read through one index per
  sort order: page 126 costs what page 1 costs. Filters and sorts come from an allow-list.
- **Documentation generated from the code.** OpenAPI 3.1, built from the same Zod schemas that
  validate every request, with an interactive page at `/docs`.
- **Tested against a real database.** Over 350 tests, and no mocks: every test that needs a
  database uses a real PostgreSQL. CI fails if coverage drops below 90% of lines.
- **Checked on every pull request.** Format, lint (NASA/JPL's "Power of Ten" rules), types,
  tests, commit messages, a Docker smoke test, this README's quick start, and security scans:
  CodeQL, dependency review, npm audit and Trivy.

![The API documentation at /docs: the title, a short guide to logging in and to errors, the Authorize button, and the first groups of routes](./docs/images/api-docs.png)

## Tech stack

| Area          | Choice                                                                             |
| ------------- | ---------------------------------------------------------------------------------- |
| Language      | TypeScript 6 (strictest settings) on Node.js 26 LTS                                |
| Web framework | Fastify 5                                                                          |
| Database      | PostgreSQL 16 with Prisma 7                                                        |
| Validation    | Zod 4 (via fastify-type-provider-zod)                                              |
| Auth          | JWT access tokens, rotating refresh tokens, argon2id, rate limiting                |
| Authorization | Role-based (owner / admin / member), with database locks protecting the invariants |
| API design    | Nested resources, keyset (cursor) pagination, allow-listed filters and sorts       |
| API docs      | OpenAPI 3.1 generated from the Zod schemas, Swagger UI at `/docs`                  |
| Testing       | Vitest against a real Postgres, with coverage thresholds                           |
| Code quality  | ESLint with the NASA/JPL "Power of Ten" rules, Prettier, commitlint, Husky         |
| Security      | CodeQL, dependency review, npm audit, Trivy, OpenSSF Scorecard, Dependabot         |
| Packaging     | Docker (multi-stage, pinned by digest, non-root) and Docker Compose                |
| CI/CD         | GitHub Actions; tagged releases publish images to GitHub Container Registry        |

## Try it in a few minutes

You need Git, and Docker with Compose v2 (Docker Desktop includes it):

```bash
git clone https://github.com/MITRAKER/production-rest-api.git
cd production-rest-api
docker compose up --build -d     # Postgres, the migrations, then the API on port 3000
docker compose run --rm seed     # the demo data: 4 users, 2 workspaces, 4 projects, 42 tasks
```

Then open [localhost:3000/docs](http://localhost:3000/docs), where every route has **Try it
out**: fill in the fields and press **Execute**.

1. `POST /auth/login` with `{"email": "alice@example.com", "password": "demo-password"}`. Copy
   the `accessToken` from the answer, press **Authorize** (above the routes), and paste it there.
2. `GET /workspaces`: Alice's two workspaces, with her role in each. Copy the id of Acme Inc.
3. `GET /workspaces/{workspaceId}/projects`: Acme's projects. Copy the id of "Website relaunch".
4. `GET /workspaces/{workspaceId}/projects/{projectId}/tasks`: its tasks. Try `limit=2`,
   `sort=dueDate`, `order=asc` and `status=IN_PROGRESS`:

![Try it out on the task list, with limit=2, sort=dueDate, order=asc and status=IN_PROGRESS: the request URL, and the 200 answer, which starts with the two in-progress tasks due first, "Write the home page copy" and "Write the pricing page copy"](./docs/images/api-docs-try-it.png)

Every demo account has the password `demo-password`:

| Log in as           | Role                                        | Try                                                                        |
| ------------------- | ------------------------------------------- | -------------------------------------------------------------------------- |
| `alice@example.com` | owner of Acme Inc., member of Wilson Design | the steps above                                                            |
| `bob@example.com`   | admin of Acme Inc.                          | `GET /workspaces/{workspaceId}/invitations` for Acme: Erin's invitation    |
| `carol@example.com` | member of Acme Inc.                         | the same request: `403 FORBIDDEN` (only admins and owners see invitations) |
| `dave@example.com`  | owner of Wilson Design                      | Acme's routes: `404 NOT_FOUND`, as for an id that doesn't exist            |

Or from a terminal, with curl and jq:

```bash
TOKEN=$(curl -s localhost:3000/auth/login -H 'content-type: application/json' \
  -d '{"email":"alice@example.com","password":"demo-password"}' | jq -r .accessToken)
curl -s localhost:3000/workspaces -H "authorization: Bearer $TOKEN" | jq -c '.data[] | {name, role}'
# {"name":"Acme Inc.","role":"OWNER"}
# {"name":"Wilson Design","role":"MEMBER"}
```

"Website relaunch" has 25 tasks: the first page holds 20, and its `nextCursor`, sent back as
`cursor`, gets the other 5. Due dates count from the day you run the seed, so some tasks are
always overdue. Erin's invitation expires 7 days after the seed, like any invitation: start over
(below) to get it back. The seed sends everything through the API, so every rule the API enforces
applies to the demo data too ([LEARNING.md, chapter 7](./LEARNING.md#concept-2-through-the-front-door)).
Because every demo account shares a published password, the seed refuses to run when
`NODE_ENV` is `production`, and only fills a database that has no users.

`docker compose down` stops everything, and `docker compose down -v` also deletes the database.
To start over with fresh demo data, run the second one, then the `up` and `seed` commands again.

## Develop locally

You need Node.js 26 (the version in [`.nvmrc`](./.nvmrc)) and Docker. If you tried the
containers above, stop them first (`docker compose down`): their API also uses port 3000.

```bash
nvm install                  # Node.js 26, from .nvmrc
cp .env.example .env
docker compose up -d db      # start Postgres (also creates the api_test database)
npm install                  # also installs the Git hooks
npm run db:migrate           # create the tables
npm run db:seed              # optional: the demo data, into a database with no users
npm run dev                  # the API, with its docs at http://localhost:3000/docs
```

In a second terminal, `npm run check` runs the same format, lint, type and test checks as CI
(the tests use their own database). [CONTRIBUTING.md](./CONTRIBUTING.md) is the full guide.

## How a request is handled

```mermaid
flowchart TD
    request["Request to a workspace's route"] --> token{"A valid access token?"}
    token -->|no| e401["401: the body is never read"]
    token -->|yes| input{"A JSON body of at most 64 KB, and valid params, query and body?"}
    input -->|no| e400["400, 413 or 415"]
    input -->|yes| member{"A member of the workspace?"}
    member -->|no| e404["404, as if it didn't exist"]
    member -->|yes| role{"Does their role allow it?"}
    role -->|no| e403["403"]
    role -->|yes| service["The business rules, then the queries (Prisma)"]
    service -->|a rule says no| rule["An error such as 409 LAST_OWNER or 400 ASSIGNEE_NOT_MEMBER"]
    service -->|yes| ok["200, 201 or 204"]
```

The token is checked first, in an `onRequest` hook: without a valid one, the API answers `401`
before it even reads the body. Fastify then parses the input and checks it against the route's
Zod schemas. The membership and role checks run in the service, through
[`workspaces.access.ts`](./src/modules/workspaces/workspaces.access.ts). Most writes run them,
and the write itself, in one transaction that starts by locking the workspace, so what was
checked stays true until the write commits. Every error, from any step, goes through
[one error handler](./src/plugins/error-handler.ts) and has the same shape.

## Data model

```mermaid
erDiagram
    User ||--o{ RefreshToken : "has"
    User ||--o{ Membership : "has"
    Workspace ||--|{ Membership : "has, at least its owner"
    Workspace ||--o{ Invitation : "has"
    Workspace ||--o{ Project : "holds"
    Project ||--o{ Task : "holds"
    User |o--o{ Task : "is assigned"

    Membership {
        uuid workspace_id PK, FK
        uuid user_id PK, FK
        enum role "OWNER, ADMIN or MEMBER"
    }
    Task {
        uuid workspace_id FK "a copy of its project's"
        uuid project_id FK
        enum status "TODO, IN_PROGRESS or DONE"
        enum priority "LOW, MEDIUM or HIGH"
        date due_date "a calendar day, or none"
        uuid assignee_id FK "a member, or none"
    }
```

A task's copy of `workspace_id` can't go wrong: its foreign key covers both its project and its
workspace ([LEARNING.md, chapter 5](./LEARNING.md#concept-1-nested-resources-stay-inside-their-tenant)).
Refresh and invitation tokens are stored only as SHA-256 hashes. Not drawn: who created each
project and task, who sent each invitation, and the timestamps. The whole schema is in
[`prisma/schema.prisma`](./prisma/schema.prisma).

## Design decisions and trade-offs

Each one is explained, with the alternatives, in [LEARNING.md](./LEARNING.md):

- **One schema per route, four jobs.** A route's Zod schemas validate the request, type the
  handler, drop any field the answer's schema doesn't list (so a password hash can't slip out),
  and generate the OpenAPI document, so `/docs` can't drift from the code. Cost: three library
  quirks needed small fixes ([chapter 6](./LEARNING.md#concept-7-when-a-library-gets-it-almost-right)).
- **Short-lived access tokens, revocable refresh tokens.** Access tokens are 15-minute JWTs
  (HS256, with the algorithm pinned), checked without a database query. Refresh tokens are
  random, stored as SHA-256 hashes and rotated on every use; reusing an old one ends the
  session. Cost: an access token stays valid until it expires, even after a logout
  ([chapter 2](./LEARNING.md#concept-4-access-tokens-jwt)).
- **Tenants can't see each other.** Every id in a URL is part of the lookup, so a project or
  task id from another workspace is simply not found. Outsiders get the same `404` as for a
  workspace that doesn't exist, and members without the role get `403`
  ([chapter 4](./LEARNING.md#concept-4-404-for-outsiders-403-for-members)).
- **Rules that hold under concurrency.** "A workspace always has an owner" and "a task is only
  assigned to a member" are checked in a transaction, under an advisory lock on the workspace:
  exclusive for membership and role changes, shared for task writes. The locks queue fairly, so
  a stream of task edits can't starve a member's removal, and they're always taken in the same
  order (workspace, project, task), so two requests can't deadlock on them. Cost: two
  workspaces whose ids hash to the same lock number may wait for each other: slower, never wrong
  ([chapter 5](./LEARNING.md#concept-11-shared-and-exclusive-locks-a-fair-queue-and-a-fixed-lock-order)).
- **Keyset pagination, not `OFFSET`.** A page starts after the last row of the one before, with
  the id as a tiebreaker, so rows added in the meantime don't shift the pages. Cursors are
  opaque, validated, and only accepted for the list and sort they came from. Cost: no "jump to
  page N", and no total count
  ([chapter 5](./LEARNING.md#concept-2-why-paginate-and-why-not-with-offset)).
- **Error codes are a contract.** Every error answer has a `code` from one list, Fastify's own
  error names are translated, and every error answer is checked against the documented schema
  before it's sent. Cost: it's this API's own format, not the RFC 9457 standard
  ([chapter 6](./LEARNING.md#concept-1-an-error-code-is-a-promise)).
- **Every resource has a bound.** Body size, input strings and arrays, page size, the database
  pool, timeouts and quotas all have a maximum, and a test fails if an input schema leaves a
  string or an array without one. Cost: only what exists at once is bounded, so used refresh
  tokens and invitations pile up until a cleanup job exists
  ([chapter 3](./LEARNING.md#rule-3-bounded-resources)).

## Quality and security

Every pull request runs these checks in GitHub Actions
([CONTRIBUTING.md](./CONTRIBUTING.md#quality-gates) has the details):

| Check                | Tools                                                  | Catches                                                                                                      |
| -------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Format, lint, types  | Prettier, ESLint, TypeScript                           | an unformatted file, any lint warning, any type error                                                        |
| Tests and coverage   | Vitest, against PostgreSQL 16                          | a failing test, or coverage under 90% of lines, statements or functions, or 85% of branches                  |
| Commits and PR title | commitlint                                             | a message that doesn't follow Conventional Commits                                                           |
| Dependencies         | `npm audit`, `npm audit signatures`, dependency review | a known high or critical vulnerability, an invalid signature, an unexpected license                          |
| Docker images        | `docker build`, a smoke test, Trivy                    | images that don't build, migrate, load the demo data, start and log Alice in; a fixable high or critical CVE |
| Quick start          | Docker Compose, with this README's commands            | "Try it" no longer working: Compose doesn't start, the seed fails, or Alice can't log in                     |
| Code scanning        | CodeQL, on the code and the workflows                  | new security alerts                                                                                          |

**Tests.** Over 350 tests, and no mocks: every test that needs a database uses a real
PostgreSQL, because a mock can accept a query that Postgres would reject. They cover the unhappy
paths: roles that may not act (`403`), outsiders (`404`), missing tokens (`401`), invalid input
(`400`), quotas, reused tokens and races. The important ones were run against the bug they're
meant to catch, to see them fail ([chapter 5](./LEARNING.md#how-we-know-the-tests-work)).

**Coding rules.** NASA/JPL's "Power of Ten" rules for safety-critical code, adapted to
TypeScript: no recursion (checked by [a lint rule written for this project](./eslint-rules/no-recursion.js)),
no `while` loops, a complexity of at most 10, functions of at most 60 lines, no `any`, no
forgotten promise, and zero warnings. Code review and tests enforce the rest, like bounded
resources and assertions ([chapter 3](./LEARNING.md#concept-3-nasajpls-power-of-ten-rules)).

**Security.** Login answers the same, in the same time, for an unknown email and a wrong
password, and it's rate limited. A test records every log line at the `trace` level and finds
no password or token. The images run as a non-root user, without npm, and every GitHub Action
is pinned to a commit SHA. [SECURITY.md](./SECURITY.md) lists the defenses and the known
limitations.

## Endpoints

The full reference is generated from the code: [`localhost:3000/docs`](http://localhost:3000/docs)
shows every route, what it accepts, what it answers and why. The OpenAPI 3.1 document behind
it is served at `/docs/json` and committed as [`openapi.json`](./openapi.json), ready for
Postman or a client generator. An overview:

| Method               | Path                                                         | Description                                              |
| -------------------- | ------------------------------------------------------------ | -------------------------------------------------------- |
| GET                  | `/health/live`                                               | Liveness probe (process is up)                           |
| GET                  | `/health/ready`                                              | Readiness probe (database reachable)                     |
| GET                  | `/docs`, `/docs/json`                                        | API documentation, and the OpenAPI document behind it    |
| POST                 | `/auth/register`                                             | Create an account, returns access + refresh tokens       |
| POST                 | `/auth/login`                                                | Log in, returns access + refresh tokens                  |
| POST                 | `/auth/refresh`                                              | Exchange a refresh token for a new pair (rotation)       |
| POST                 | `/auth/logout`                                               | Revoke the session's refresh tokens                      |
| GET                  | `/users/me`                                                  | Current user (requires `Authorization: Bearer <token>`)  |
| POST                 | `/workspaces`                                                | Create a workspace (you become its owner)                |
| GET                  | `/workspaces`                                                | Workspaces you belong to, with your role                 |
| GET / PATCH / DELETE | `/workspaces/:workspaceId`                                   | Read (member), rename (admin+), delete (owner)           |
| GET                  | `/workspaces/:workspaceId/members`                           | List members and roles                                   |
| PATCH / DELETE       | `/workspaces/:workspaceId/members/:userId`                   | Change role (owner), remove or leave                     |
| POST / GET           | `/workspaces/:workspaceId/invitations`                       | Invite by email, list pending (admin+)                   |
| DELETE               | `/workspaces/:workspaceId/invitations/:invitationId`         | Revoke an invitation (admin+)                            |
| POST                 | `/invitations/accept`                                        | Join a workspace with an invitation token                |
| POST / GET           | `/workspaces/:workspaceId/projects`                          | Create a project (admin+), list projects                 |
| GET / PATCH / DELETE | `/workspaces/:workspaceId/projects/:projectId`               | Read (member), rename, or delete with its tasks (admin+) |
| POST / GET           | `/workspaces/:workspaceId/projects/:projectId/tasks`         | Create a task (member), list with filters and sorting    |
| GET / PATCH / DELETE | `/workspaces/:workspaceId/projects/:projectId/tasks/:taskId` | Read, edit (member), delete (its creator or admin+)      |

Everything except `/health/*`, `/auth/*` and `/docs` requires
`Authorization: Bearer <accessToken>`, and without a valid one the answer is `401` before the
request body is even read. Non-members get `404` for a workspace's routes, and members without
the needed role get `403`.

Project and task lists come one page at a time: `?limit=` sets the page size (20 by default,
at most 100), and the response's `nextCursor` gets the next page (`&cursor=…`) until it is
`null`. Tasks can be filtered by `status`, `priority`, `assigneeId` (or `none`), a due date
range (`dueFrom`, `dueTo`) and title text (`q`), and sorted by `createdAt`, `updatedAt` or
`dueDate` (`order=asc` or `desc`). [LEARNING.md](./LEARNING.md) chapter 5 explains how it
works.

## Errors

Every error answer has the same shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [{ "path": "/email", "message": "Invalid email address" }]
  }
}
```

Programs switch on `code`: a code never changes once released. The `message` is for people,
and its wording may change. `details` comes only with `VALIDATION_ERROR`, one entry per
problem. Every code, by status:

| Status | Codes                                                                                      |
| ------ | ------------------------------------------------------------------------------------------ |
| 400    | `VALIDATION_ERROR`, `INVALID_JSON`, `INVALID_CURSOR`, `ASSIGNEE_NOT_MEMBER`, `BAD_REQUEST` |
| 401    | `UNAUTHORIZED`, `INVALID_CREDENTIALS`, `INVALID_REFRESH_TOKEN`                             |
| 403    | `FORBIDDEN`, `INVITATION_EMAIL_MISMATCH`                                                   |
| 404    | `NOT_FOUND`, `INVITATION_NOT_FOUND`                                                        |
| 409    | `EMAIL_TAKEN`, `LAST_OWNER`, `ALREADY_MEMBER`, `INVITATION_PENDING`, `LIMIT_REACHED`       |
| 410    | `INVITATION_EXPIRED`                                                                       |
| 413    | `PAYLOAD_TOO_LARGE` (a body over 64 KB)                                                    |
| 414    | `BAD_REQUEST` (an id in the path longer than 100 characters)                               |
| 415    | `UNSUPPORTED_MEDIA_TYPE` (a body that isn't JSON, even `text/plain`)                       |
| 429    | `RATE_LIMITED` (too many login, sign-up or refresh attempts)                               |
| 500    | `INTERNAL_ERROR`, with a generic message: the details only go to the logs                  |

`BAD_REQUEST` covers any other client error, with the status that fits (a URL that isn't valid
gets `400`). `/docs` lists the statuses each route can answer, with an example of each.

Two kinds of answers have another shape. The readiness probe's `503` is
`{ "status": "error", "database": "down" }`, for load balancers. And the HTTP server itself
answers a few requests that never reach the API, in Fastify's shape
(`{ "statusCode", "error", "message" }`, with no `code`): one it can't read (`400`), headers
over 16 KB (`431`), a request that takes over 30 seconds to arrive (`408`), and one that
arrives while the server shuts down (`503`).

Every answer from the API carries an `x-request-id` header. Quote it in a bug report: it finds
that request's lines in the logs. A proxy in front of the API can send its own `x-request-id`, and
the API keeps it if it looks like an id (letters, digits and `-_.:`, at most 128 characters),
so one id follows the request through every service.

## Scripts

| Command                       | What it does                                                 |
| ----------------------------- | ------------------------------------------------------------ |
| `npm run dev`                 | Start with auto-reload                                       |
| `npm run check`               | Run the format, lint, type and test checks, as CI does       |
| `npm test`                    | Run the test suite                                           |
| `npm run test:coverage`       | Run the tests and fail if coverage is below the thresholds   |
| `npm run lint` / `lint:fix`   | Lint with zero warnings allowed / fix what can be auto-fixed |
| `npm run format`              | Format every file with Prettier                              |
| `npm run typecheck`           | Type-check without building                                  |
| `npm run build` / `npm start` | Compile and run the production build                         |
| `npm run db:migrate`          | Create and apply a migration in development                  |
| `npm run db:seed`             | Load the demo data into a database with no users             |
| `npm run openapi`             | Rewrite `openapi.json` after changing a route                |

## Roadmap

The project was built in seven steps, each one a chapter of [LEARNING.md](./LEARNING.md):

- [x] Skeleton, health checks, tests, Docker, CI
- [x] JWT authentication with refresh token rotation
- [x] Professional quality: CI/CD, security scanning, NASA/JPL coding rules
- [x] Workspaces, invitations and role-based access control
- [x] Projects and tasks with pagination, filtering, sorting
- [x] Consistent errors, logs and OpenAPI docs
- [x] Seed data and a recruiter-ready README

Not built yet, as [SECURITY.md](./SECURITY.md#known-limitations) and LEARNING.md already say:

- [ ] Email verification: today anyone can register any email address, so an invitation link
      works for whoever registers the invited email first.
- [ ] Invitation emails: the API returns an invitation's token once, for the inviter to share.
- [ ] Password reset.
- [ ] A cleanup job for used and revoked refresh tokens and invitations, which are all kept.

## Documents

- [LEARNING.md](./LEARNING.md): every step, its design decisions and the concepts behind them
- [CONTRIBUTING.md](./CONTRIBUTING.md): setup, workflow, coding rules, tests and releases
- [SECURITY.md](./SECURITY.md): how to report a vulnerability, and the defenses in place
- [CHANGELOG.md](./CHANGELOG.md): what changed in each release
- [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md): how we work together

## The story behind the build

### Why I built it

Most tutorial APIs stop at "create, read, update, delete" for one user. The
interesting problems start when people share things: who may see a
workspace, what happens when two owners leave at the same instant, how to
page through ten thousand tasks without slowing down, and how to keep the
documentation from lying about the code. I built a team task tracker to work
through those problems the way a production team would, with the reasons
written down.

### How I thought about it

Seven steps, each a chapter in [LEARNING.md](LEARNING.md): the skeleton,
authentication, the engineering standards, workspaces and roles, projects and
tasks, errors and documentation, and demo data with this README. The
[design decisions and trade-offs](#design-decisions-and-trade-offs) above list
what each choice cost.

Two habits ran through all of it. **Write the rule down, then prove it
holds under pressure**: "a workspace always has an owner" has a race test that
fails every time without the lock. And **test against the real thing**: every
test that needs a database uses a real PostgreSQL, because a mock can say yes
to a query that Postgres refuses.

### The tools I chose, and the ones I didn't

| Need                | I chose                                                                                                                       | I passed on                    | Why                                                                                                                                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Web framework       | Fastify 5                                                                                                                     | Express                        | Schemas built in (validation and serialization from one description), plugins with clear scope, async handlers, and structured logging with pino out of the box                                              |
| Database            | PostgreSQL with Prisma 7                                                                                                      |                                | A typed client catches typos at compile time. Postgres gives me transactions, advisory locks and the indexes keyset pagination needs                                                                         |
| Validation and docs | Zod schemas, one per route, doing four jobs                                                                                   | Hand-written OpenAPI           | The same schema validates the request, types the handler, strips fields the answer doesn't list (so a password hash can't slip out) and generates the OpenAPI document, so `/docs` can't drift from the code |
| Passwords           | argon2id                                                                                                                      | Fast hashes such as SHA-256    | Fast hashes let a GPU try billions of guesses against a leaked database. argon2id is slow and memory-hard on purpose                                                                                         |
| Sessions            | 15-minute JWT access tokens and random refresh tokens, stored as hashes and rotated on every use                              | Long-lived JWTs alone          | Access tokens are checked without a database query; refresh tokens can be revoked, and reusing an old one ends the session                                                                                   |
| Pagination          | Keyset (cursor) pagination with the id as a tiebreaker                                                                        | `OFFSET`                       | Page 126 costs what page 1 costs, and rows added in the meantime don't shift the pages. The cost: no "jump to page N" and no total count                                                                     |
| Concurrency         | Transactions plus advisory locks, shared for task writes and exclusive for membership changes, always taken in the same order | Checking in code, then writing | Check-then-act races (TOCTOU) are real: two owners leaving at once can leave a workspace with none                                                                                                           |
| Errors              | One error format with a `code` from a fixed list, checked against the documented schema before it's sent                      | RFC 9457 problem details       | A code is a promise clients can switch on. The cost is a format of this API's own, which the README says openly                                                                                              |
| Tests               | Vitest against a real Postgres, 90% line coverage gate                                                                        | Mocked database                | Mocks can lie                                                                                                                                                                                                |
| Code standard       | ESLint with the NASA/JPL "Power of Ten" rules, Prettier, commitlint                                                           |                                | Every input string and array has a maximum, no promise is left floating, and every function fits on a screen                                                                                                 |

### Trade-offs I accepted

- **An access token stays valid until it expires, even after a logout.** That
  is the price of checking it without a database query; the 15-minute
  lifetime bounds it.
- **Two workspaces whose ids hash to the same lock number may wait for each
  other.** Slower, never wrong.
- **Outsiders get `404`, members without the role get `403`.** Someone outside
  a workspace can't even learn it exists.
- **Some things aren't built yet, and the README says so:** email
  verification, invitation emails, password reset, and a cleanup job for used
  tokens.

### What I learned

- **Libraries get it almost right.** The generated OpenAPI had duplicate
  schemas, lost examples next to a `$ref`, and trailing-slash routes. I found
  them by reading the generated document and the page, and the fixes came
  from reading the libraries' code in `node_modules`.
- **Race tests must fail without the fix.** Each lock was removed once on
  purpose to prove its test catches the race.
- **Security is mostly about ids.** Every id in a URL is part of the lookup,
  so a task id from another workspace is simply not found. That closes IDOR,
  the most common API vulnerability.

### Skills this project shows

**Hard skills:** TypeScript (strictest settings) on Node.js, Fastify, REST
API design (nested resources, status codes, error contracts), PostgreSQL
(transactions, advisory locks, indexes for keyset pagination), Prisma,
authentication and authorization (argon2id, JWT, refresh token rotation,
RBAC, multi-tenancy), OpenAPI 3.1, Vitest, Docker, CI/CD with GitHub Actions
(CodeQL, Trivy, npm audit, dependency review, OpenSSF Scorecard, a test of
this README's quick start), and tagged releases to GitHub Container Registry.

**Soft skills:** thinking like an attacker and like a concurrent user, writing
every trade-off down with its cost, being upfront about what isn't built, and
writing documentation for a reader in a hurry.

I built this with Claude Code as a pair programmer. I set the direction, made
the design calls, reviewed every change and held it to the checks above.

## License

[MIT](./LICENSE)
