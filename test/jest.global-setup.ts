// Runs once in the Jest parent process, before any worker starts.
//
// The business rules are written in local time (the financial year starts at
// 1 April 00:00 local, month labels, "today"), and production runs in India.
// Pin the zone so a test gives the same answer on a laptop, in CI and on the
// server. (jest.setup-env.ts repeats this for runs with --runInBand.)
export default async function globalSetup(): Promise<void> {
  process.env.TZ = 'Asia/Kolkata';
}
