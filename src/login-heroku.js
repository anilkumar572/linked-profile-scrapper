#!/usr/bin/env node
/**
 * Save a LinkedIn session to Heroku Postgres from your Mac.
 *
 * Usage:
 *   HEROKU_APP=secret-waters-41958 node src/login-heroku.js
 *
 * Or set HEROKU_DATABASE_URL directly (from `heroku config:get DATABASE_URL`).
 */
require('dotenv').config();
const { execSync } = require('child_process');
const { runLogin } = require('./login-once');

const app = process.env.HEROKU_APP;
if (!process.env.HEROKU_DATABASE_URL && !process.env.DATABASE_URL) {
  if (!app) {
    console.error('Set HEROKU_APP=<your-app-name> or HEROKU_DATABASE_URL=<postgres-url>');
    process.exit(1);
  }
  process.env.DATABASE_URL = execSync(`heroku config:get DATABASE_URL -a ${app}`, {
    encoding: 'utf8',
  }).trim();
} else if (process.env.HEROKU_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.HEROKU_DATABASE_URL;
}

console.log(`Saving session to Heroku Postgres (${app || 'HEROKU_DATABASE_URL'})...\n`);

runLogin({ headed: true })
  .then(() => {
  console.log('\nDone. Verify with:');
  const publicUrl = process.env.PUBLIC_URL || `https://${app || 'YOUR-APP'}.herokuapp.com`;
  console.log(`  curl ${publicUrl}/health`);
    process.exit(0);
  })
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
