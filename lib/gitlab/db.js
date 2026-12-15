/**
 * lib/gitlab/db.js — raw pg pool for the GitLab mirror tables.
 *
 * Same pattern as lib/mail/db.js and lib/dingtalk/db.js: the tables live
 * outside the Prisma client, so every query goes through SQL.
 */

import { createRequire } from 'module';
import config from '@/lib/config';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');

const globalForGitlab = globalThis;

export function getPool() {
  if (!globalForGitlab.__gitlabPool) {
    globalForGitlab.__gitlabPool = new Pool({
      connectionString: config.databaseUrl,
      max: 5,
    });
  }
  return globalForGitlab.__gitlabPool;
}

export async function query(text, params) {
  const pool = getPool();
  return pool.query(text, params);
}
