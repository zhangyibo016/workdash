/**
 * lib/ft/db.js — raw pg pool for the fine-tune pipeline tables (0007).
 * Same pattern as lib/mail/db.js / lib/dingtalk/db.js.
 */

import { createRequire } from 'module';
import config from '@/lib/config';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');

const globalForFt = globalThis;

export function getPool() {
  if (!globalForFt.__ftPool) {
    globalForFt.__ftPool = new Pool({
      connectionString: config.databaseUrl,
      max: 5,
    });
  }
  return globalForFt.__ftPool;
}

export async function query(text, params) {
  const pool = getPool();
  return pool.query(text, params);
}
