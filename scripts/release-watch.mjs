#!/usr/bin/env node
// Release tamper alarm, hourly (release-watch.yml): a stolen token could publish a poisoned
// installer. Anything not uploaded by github-actions[bot], or a file changed long after release,
// alerts. The window overlaps runs, so twice beats never. Alerts carry no details (the channel is
// readable); the run log does.

const BOT = 'github-actions[bot]';
const LOOKBACK_HOURS = 2;
// An asset re-uploaded this long after its release was published counts as a swap.
const SWAP_GRACE_HOURS = 6;

const HOUR = 3600_000;

export function findTampering(releases, now = Date.now()) {
  const since = now - LOOKBACK_HOURS * HOUR;
  const recent = (iso) => iso && Date.parse(iso) >= since;
  const out = [];
  for (const r of releases) {
    if (r.draft) continue; // drafts are invisible to users and the updater
    const tag = r.tag_name;
    if (r.author?.login !== BOT && (recent(r.created_at) || recent(r.published_at))) {
      out.push({ kind: 'release-by-person', detail: `${tag} was published by ${r.author?.login ?? 'unknown'}, not the release workflow` });
    }
    const published = Date.parse(r.published_at ?? r.created_at);
    for (const a of r.assets ?? []) {
      if (a.uploader?.login !== BOT && (recent(a.created_at) || recent(a.updated_at))) {
        out.push({ kind: 'asset-by-person', detail: `${tag}/${a.name} was uploaded by ${a.uploader?.login ?? 'unknown'}` });
      }
      const changed = Date.parse(a.updated_at ?? a.created_at);
      if (recent(a.updated_at) && changed - published > SWAP_GRACE_HOURS * HOUR) {
        out.push({ kind: 'asset-swapped', detail: `${tag}/${a.name} changed ${Math.round((changed - published) / HOUR)}h after the release was published` });
      }
    }
  }
  return out;
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY ?? 'itsdestin/youcoded';
  const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=30`, {
    headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' },
  });
  // WHY fail loudly: a check that cannot read the releases must not look like a quiet hour.
  if (!res.ok) throw new Error(`could not list releases: HTTP ${res.status}`);
  const findings = findTampering(await res.json());
  for (const f of findings) console.log(`::warning::${f.kind}: ${f.detail}`);
  if (!findings.length) { console.log('No unexpected release changes in the last hours.'); return; }
  const topic = process.env.NTFY_TOPIC;
  if (!topic) { console.log('NTFY_TOPIC not set; findings are only in this log.'); return; }
  const r = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: 'POST',
    headers: { Title: 'YouCoded security', Priority: 'urgent', Tags: 'rotating_light' },
    body: "A YouCoded app release changed outside the normal release process. If this wasn't you, check now.",
  });
  if (!r.ok) throw new Error(`ntfy answered ${r.status}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
