/**
 * services/dingtalk-digest/entities.js — identity & authority priors.
 *
 * The Attention Index cannot score a message until it knows who sent it and
 * through which group (guide §2/§10: the same sentence means different things
 * from a physics teacher vs a friend). Priors come from the vault's entity
 * pages:
 *
 *   people/<slug>.md  — type: person, dingtalk_open_id / dingtalk_user_id,
 *                       aliases, attention.base_priority, authority: {domain: level}
 *   groups/<slug>.md  — type: communication_group, external_id (the dingtalk
 *                       open_conversation_id), attention.base_priority,
 *                       authority: {...}, sync_exclude: true for social groups
 *
 * Missing pages degrade to neutral priors — never block compilation.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';

function normName(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, '');
}

export class EntityIndex {
  constructor(vaultDir) {
    this.vaultDir = vaultDir;
    this.peopleByOpenId = new Map(); // dingtalk_open_id -> prior
    this.peopleByUserId = new Map(); // dingtalk_user_id -> prior
    this.peopleByName = new Map();   // normalized name/alias -> prior
    this.groupsByCid = new Map();    // open_conversation_id -> prior
    this.groupsByName = new Map();   // normalized title -> prior
    this._loaded = false;
  }

  load() {
    if (this._loaded) return this;
    this._loaded = true;
    this._scanDir('people', (data, slug, title) => {
      const prior = {
        slug: `people/${slug}`,
        name: title,
        role: data.role || null,
        attention: Number(data?.attention?.base_priority ?? data?.attention ?? 0.5),
        authority: data.authority && typeof data.authority === 'object' ? data.authority : {},
        confirmed: data.relationship_confirmed === true || data.needs_verification !== true,
      };
      for (const id of [data.dingtalk_open_id, data['dingtalk open_id']]) {
        if (id) this.peopleByOpenId.set(String(id), prior);
      }
      if (data.dingtalk_user_id) this.peopleByUserId.set(String(data.dingtalk_user_id), prior);
      for (const alias of [title, ...(data.aliases || []), data.english_name]) {
        const key = normName(alias);
        if (key && !this.peopleByName.has(key)) this.peopleByName.set(key, prior);
      }
    });
    this._scanDir('groups', (data, slug, title) => {
      const prior = {
        slug: `groups/${slug}`,
        name: title,
        groupRole: data.group_role || null,
        attention: Number(data?.attention?.base_priority ?? data?.attention ?? 0.5),
        authority: data.authority && typeof data.authority === 'object' ? data.authority : {},
        syncExclude: data.sync_exclude === true,
      };
      if (data.external_id) this.groupsByCid.set(String(data.external_id), prior);
      const key = normName(title);
      if (key) this.groupsByName.set(key, prior);
    });
    return this;
  }

  _scanDir(sub, fn) {
    const dir = path.join(this.vaultDir, sub);
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.md')) continue;
      try {
        const raw = readFileSync(path.join(dir, file), 'utf8');
        const { data } = matter(raw);
        if (!data || String(data.type || '').toLowerCase() !== (sub === 'people' ? 'person' : 'communication_group')) continue;
        fn(data, file.replace(/\.md$/, ''), data.title || file.replace(/\.md$/, ''));
      } catch {
        // Unreadable page: skip it, priors degrade to neutral.
      }
    }
  }

  /** Person prior by any dingtalk id, falling back to display name. */
  person({ openId, userId, name } = {}) {
    this.load();
    let prior = null;
    if (openId) prior = this.peopleByOpenId.get(String(openId)) || null;
    if (!prior && userId) prior = this.peopleByUserId.get(String(userId)) || null;
    if (!prior && name) prior = this.peopleByName.get(normName(name)) || null;
    return prior || { slug: null, name: name || null, attention: 0.5, authority: {}, confirmed: false };
  }

  /** Group prior by open conversation id, falling back to title. */
  group({ cid, title } = {}) {
    this.load();
    let prior = null;
    if (cid) prior = this.groupsByCid.get(String(cid)) || null;
    if (!prior && title) prior = this.groupsByName.get(normName(title)) || null;
    return prior || { slug: null, name: title || null, attention: 0.5, authority: {}, syncExclude: false };
  }
}
