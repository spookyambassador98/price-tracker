// Run `prisma migrate deploy` only for production builds.
// Preview builds have no database env vars (and must never migrate the
// production database), so they skip this step and still build the app.
import { execSync } from "node:child_process";

if (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production") {
  console.log(`[migrate] VERCEL_ENV=${process.env.VERCEL_ENV}: skipping prisma migrate deploy`);
} else {
  execSync("npm run prisma:deploy --workspace price-tracker-server", { stdio: "inherit" });
}
