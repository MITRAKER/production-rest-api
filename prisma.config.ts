import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  // `npx prisma db seed` (or `npm run db:seed`) runs the seed command. Since
  // Prisma 7, nothing runs it on its own: not migrate dev, not migrate reset.
  migrations: { path: 'prisma/migrations', seed: 'tsx prisma/seed.ts' },
  // Read directly (not with env()) so `prisma generate` also works in a
  // Docker build, where no database exists yet. Migrations still need it set.
  datasource: { url: process.env['DATABASE_URL'] ?? '' },
});
