import { loadMeetingVaultContext } from '@/lib/meetingPipeline/vaultContext';

const CACHE_TTL_MS = 60_000;
let cache = { at: 0, directory: null };

function buildDirectory(ctx) {
  const people = (ctx.people || []).map((name) => {
    const displayName = ctx.peopleTitles?.[name] || name;
    const aliases = [];
    for (const [alias, canonical] of Object.entries(ctx.peopleAliases || {})) {
      if (canonical !== name) continue;
      if (alias === name.toLowerCase()) continue;
      if (alias === displayName.toLowerCase()) continue;
      aliases.push(alias);
    }
    return { name, displayName, aliases };
  });

  const lookup = new Map();
  for (const person of people) {
    lookup.set(person.name.toLowerCase(), person.name);
    lookup.set(person.displayName.toLowerCase(), person.name);
    for (const alias of person.aliases) lookup.set(alias, person.name);
  }
  return { people, lookup };
}

/**
 * Cached people-note directory for meeting prefill. `name` is the canonical
 * filename used in wikilinks; `displayName` is the human-readable title.
 */
export async function loadPeopleDirectory({ force = false } = {}) {
  if (!force && cache.directory && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.directory;
  }
  const ctx = await loadMeetingVaultContext();
  const directory = buildDirectory(ctx);
  cache = { at: Date.now(), directory };
  return directory;
}

export function resolvePersonName(name, directory) {
  const key = String(name || '').trim().toLowerCase();
  if (!key || !directory?.lookup) return null;
  return directory.lookup.get(key) || null;
}