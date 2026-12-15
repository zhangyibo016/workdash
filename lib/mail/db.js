/**
 * lib/mail/db.js — raw pg pool for the mail mirror tables.
 * Same pattern as lib/dingtalk/db.js: the tables live outside the Prisma
 * client, so everything goes through SQL.
 */

import { createRequire } from 'module';
import config from '@/lib/config';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');

const globalForMail = globalThis;

export function getPool() {
  if (!globalForMail.__mailPool) {
    globalForMail.__mailPool = new Pool({
      connectionString: config.databaseUrl,
      max: 5,
    });
  }
  return globalForMail.__mailPool;
}

export async function query(text, params) {
  const pool = getPool();
  return pool.query(text, params);
}
