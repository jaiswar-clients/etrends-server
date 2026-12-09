// Runs in every test file before it imports anything.
process.env.TZ = 'Asia/Kolkata';

// src/utils/cryptography.ts throws at import time without these two. dotenv
// never overrides a variable that is already set, so server/.env is not read
// for them and a fresh checkout (or CI) needs no .env file to run the tests.
process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef'; // 32 characters
process.env.IV = '0123456789abcdef'; // 16 characters

// A test must never reach a real database, even by mistake: point every URL the
// app could read at a closed local port. The in-memory MongoDB used by the
// integration specs is passed to Mongoose explicitly (see test/support/harness.ts).
for (const key of ['DATABASE_URL', 'TARGET_DATABASE_URL']) {
  process.env[key] = 'mongodb://127.0.0.1:1/etrends_tests_must_not_connect';
}

export {};
