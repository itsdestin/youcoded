// Sets up TestFlight outside testing for the iPhone app through Apple's App Store Connect API, so nobody has to
// click through App Store Connect by hand (Destin, 2026-12-13: "your singular objective is getting us to external
// testing"). Run by .github/workflows/ios-beta.yml; reads its orders from ios/BETA_TESTING.
//
// What it does, each step only if not already so (safe to run again):
//   1. the tester information Apple requires: description, feedback address, privacy page;
//   2. the reviewer information: contact, and the notes with the throwaway reviewer key;
//   3. an "Outside testers" group with a public link (anyone with the link can join, up to Apple's 10,000);
//   4. the named public build: its "What to test" text, added to that group, sent to Apple's tester check.
// It prints what it did and the public link, and never prints the notes (they hold the reviewer key).
//
// WHY Node with no packages: the runner already has Node, and an Apple API token is one signed line (ES256),
// which Node's own crypto makes. Nothing to install means nothing new that could be tampered with.
import crypto from 'node:crypto';
import fs from 'node:fs';

const env = (k, optional) => {
  const v = process.env[k];
  if (!v && !optional) { console.error(`${k} is missing`); process.exit(1); }
  return v || '';
};
const KEY_ID = env('APPLE_API_KEY_ID');
const ISSUER = env('APPLE_API_ISSUER');
const P8 = Buffer.from(env('APPLE_API_KEY_BASE64'), 'base64').toString('utf8');
const REVIEW_KEY = env('APP_REVIEW_ANTHROPIC_KEY', true);
const CONTACT_PHONE = env('REVIEW_CONTACT_PHONE', true);
const BUNDLE_ID = 'com.youcoded.app';
const GROUP_NAME = 'Outside testers';

// Orders: `build: <number>` (the public build's number, i.e. the TestFlight run number) and `submit: yes|no`.
const orders = fs.readFileSync(new URL('../BETA_TESTING', import.meta.url), 'utf8');
const pick = (k) => (orders.match(new RegExp(`^${k}:[ \\t]*(\\S+)`, 'm')) || [])[1] || '';
const BUILD = pick('build');
const SUBMIT = pick('submit') === 'yes';

function token() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'ES256', kid: KEY_ID, typ: 'JWT' });
  const body = b64({ iss: ISSUER, iat: now, exp: now + 15 * 60, aud: 'appstoreconnect-v1' });
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: P8, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${sig.toString('base64url')}`;
}

async function api(method, path, data) {
  const res = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify({ data }) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    // Apple's own error text, never our request body (which may carry the reviewer notes).
    let detail = text;
    try { detail = JSON.parse(text).errors.map((e) => `${e.title}: ${e.detail}`).join('; '); } catch {}
    throw new Error(`${method} ${path.split('?')[0]} → ${res.status} ${detail}`);
  }
  return text ? JSON.parse(text) : {};
}

const say = (s) => console.log(s);
// A tester's address, masked for these PUBLIC logs: enough for Destin to know who it is ("be***@i***.com"), not enough to email.
const mask = (email) => { const [l = '', d = ''] = String(email).split('@'); const tld = d.includes('.') ? d.slice(d.lastIndexOf('.')) : ''; return `${l.slice(0, 2)}***@${d.slice(0, 1)}***${tld}`; };

// Internal testers (Destin, 2026-12-13): people he trusts, invited into the Apple team with the limited Marketing
// role and only this app visible, then put in their own internal group that is given PUBLIC builds only, so nobody
// but Destin ever gets "our copy" with the cable test tools. WHY the list is a secret (INTERNAL_TESTERS, one
// "email First Last" per line) and never printed: this repo and its run logs are public, and these are private
// people's addresses. Inviting is one run; adding to the group happens on a later run, once they have accepted
// Apple's email (Apple only lets team members into an internal group).
const INTERNAL_GROUP = 'Internal testers (public builds)';
async function internalTesters(app, build) {
  // WHY two secrets (Destin, 2026-12-14, adding one more tester): a secret cannot be read back, so appending to INTERNAL_TESTERS
  // would mean rewriting the whole list blind and dropping the people already on it. INTERNAL_TESTERS_MORE holds additions.
  const lines = `${process.env.INTERNAL_TESTERS || ''}\n${process.env.INTERNAL_TESTERS_MORE || ''}`.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return;
  const groups = (await api('GET', `/v1/apps/${app.id}/betaGroups?limit=200`)).data;
  let group = groups.find((g) => g.attributes.name === INTERNAL_GROUP);
  if (!group) {
    group = (await api('POST', '/v1/betaGroups', { type: 'betaGroups', attributes: { name: INTERNAL_GROUP, isInternalGroup: true, hasAccessToAllBuilds: false, feedbackEnabled: true }, relationships: { app: { data: { type: 'apps', id: app.id } } } })).data;
    say(`Group "${INTERNAL_GROUP}": created`);
  }
  const inGroup = (await api('GET', `/v1/betaGroups/${group.id}/relationships/builds?limit=200`)).data.some((b) => b.id === build.id);
  if (!inGroup) await api('POST', `/v1/betaGroups/${group.id}/relationships/builds`, [{ type: 'builds', id: build.id }]);
  say(`Build in "${INTERNAL_GROUP}": yes`);
  for (const [n, line] of lines.entries()) {
    const [email, firstName = 'Tester', ...rest] = line.split(/\s+/);
    const lastName = rest.join(' ') || '-';
    const who = `internal tester ${n + 1} (${mask(email)})`;
    const user = (await api('GET', `/v1/users?filter[username]=${encodeURIComponent(email)}`)).data[0];
    // The state Apple holds for this person, said in every run (Destin, 2026-12-14: "idk how to see who is failing"): whether
    // they are on the Apple team yet, which role, and whether TestFlight knows them as a tester of this app.
    const known = (await api('GET', `/v1/betaTesters?filter[email]=${encodeURIComponent(email)}&filter[apps]=${app.id}`).catch(() => ({ data: [] }))).data[0];
    say(`${who}: ${user ? `on the Apple team (roles: ${(user.attributes.roles || []).join(', ') || 'none'})` : 'not on the Apple team yet'}; ${known ? `TestFlight tester, state ${known.attributes.state || 'unknown'}, invite ${known.attributes.inviteType || 'unknown'}` : 'not a TestFlight tester yet'}`);
    if (!user) {
      const pending = (await api('GET', `/v1/userInvitations?filter[email]=${encodeURIComponent(email)}`)).data[0];
      if (pending) { say(`${who}: invited, waiting for them to accept Apple's email`); continue; }
      await api('POST', '/v1/userInvitations', { type: 'userInvitations', attributes: { email, firstName, lastName, roles: ['MARKETING'], allAppsVisible: false, provisioningAllowed: false }, relationships: { visibleApps: { data: [{ type: 'apps', id: app.id }] } } });
      say(`${who}: invited (Apple emails them; run again after they accept)`);
      continue;
    }
    // WHY caught per tester (2026-12-13): Apple answered 409 "Tester(s) cannot be assigned" for one tester, and the
    // throw stopped the whole run before the build was sent for review. One tester Apple refuses must not hold up
    // the build for everyone else; the line says so and the run goes on.
    try {
      const tester = (await api('GET', `/v1/betaTesters?filter[email]=${encodeURIComponent(email)}&filter[apps]=${app.id}`)).data[0];
      if (tester) await api('POST', `/v1/betaGroups/${group.id}/relationships/betaTesters`, [{ type: 'betaTesters', id: tester.id }]);
      else await api('POST', '/v1/betaTesters', { type: 'betaTesters', attributes: { email, firstName, lastName }, relationships: { betaGroups: { data: [{ type: 'betaGroups', id: group.id }] } } });
      say(`${who}: in "${INTERNAL_GROUP}" (TestFlight emails them the build)`);
    } catch (e) { say(`${who}: Apple would not add them to "${INTERNAL_GROUP}": ${String(e?.message ?? e).split('→').pop().trim().slice(0, 200)}`); /* only Apple's reason: the address before → can hold the tester's email, and these logs are public */ }
  }
}

const NOTES = [
  'YouCoded is an open-source AI assistant (MIT licence, source at github.com/itsdestin/youcoded). The same app ships for Mac, Windows, Linux and Android.',
  '',
  'Signing in. The app works with the user\'s own AI account: a Claude or ChatGPT plan they already pay for, OpenRouter credit, or their own API key. We do not sell, resell or charge for any of them, and the app takes no payment of any kind. To try it, choose "Use an API key" on the first screen and paste the Anthropic key below; it is ours, limited to a small amount of credit. It powers the app\'s own chat. "Claude Code" sessions need a Claude subscription of the user\'s own and are not covered by this key; everything else can be reviewed with it.',
  `Key: ${REVIEW_KEY || '(not set)'}`,
  '',
  'The Linux environment. To run Claude Code, the app contains a small Linux system that runs entirely inside WebKit\'s WebAssembly engine, in the app\'s own sandbox, with no JIT entitlement and no private API. Only when the user taps "Log in with Claude" does it fetch Claude Code (Anthropic\'s own release) and standard Alpine Linux packages into that sandbox, the way iSH Shell, a-Shell, Pyto and Code App install packages today. None of it can reach outside the app\'s container or call native iOS interfaces.',
  '',
  'Community content. Themes and skills come from a public, moderated catalogue. Every item and review has a Report button, and anyone can hide everything from a maker on their device.',
].join('\n');

const DESCRIPTION = 'YouCoded is an AI assistant that runs on your own AI account: a Claude or ChatGPT plan, OpenRouter, or an API key. Chat, work on files on your phone, install skills and themes from the community marketplace, and run Claude Code on the phone itself (iOS 27 or later).';
// WHY no sign-in named first: testers use their own accounts, all treated equally (Destin, 2026-12-13); Apple's
// reviewer, who also reads this, is pointed at the API key by their own notes.
const WHAT_TO_TEST = 'Thanks for trying YouCoded on iPhone! Please try: signing in with whichever you have (a Claude plan, a ChatGPT plan, OpenRouter, or an API key), chatting, opening files the assistant makes, the Marketplace (install a theme or skill), and switching themes. Tell us anything that looks wrong or feels slow: take a screenshot in TestFlight to send feedback, or write to support@youcoded.ai.';

async function main() {
  const app = (await api('GET', `/v1/apps?filter[bundleId]=${BUNDLE_ID}`)).data[0];
  if (!app) throw new Error(`No app with bundle id ${BUNDLE_ID} in App Store Connect`);
  say(`App: ${app.attributes.name}`);

  // 1. Tester information (Apple requires a feedback address and a description before outside testing).
  const locs = (await api('GET', `/v1/apps/${app.id}/betaAppLocalizations`)).data;
  const locAttrs = { feedbackEmail: 'support@youcoded.ai', privacyPolicyUrl: 'https://itsdestin.github.io/youcoded/privacy.html', marketingUrl: 'https://itsdestin.github.io/youcoded/', description: DESCRIPTION };
  const en = locs.find((l) => l.attributes.locale === 'en-US');
  if (en) await api('PATCH', `/v1/betaAppLocalizations/${en.id}`, { type: 'betaAppLocalizations', id: en.id, attributes: locAttrs });
  else await api('POST', '/v1/betaAppLocalizations', { type: 'betaAppLocalizations', attributes: { locale: 'en-US', ...locAttrs }, relationships: { app: { data: { type: 'apps', id: app.id } } } });
  say('Tester information: set (feedback to support@youcoded.ai)');

  // 2. Reviewer information. WHY keep what is there: a contact typed in App Store Connect is never overwritten
  // with blanks; only missing fields are filled.
  const rd = (await api('GET', `/v1/apps/${app.id}/betaAppReviewDetail`)).data;
  const a = rd.attributes;
  const review = {
    contactFirstName: a.contactFirstName || 'Destin',
    contactLastName: a.contactLastName || 'Moss',
    contactEmail: a.contactEmail || 'support@youcoded.ai',
    contactPhone: a.contactPhone || CONTACT_PHONE || null,
    demoAccountRequired: false,
    notes: NOTES,
  };
  // WHY skip rather than stop: Apple refuses any change here without a phone number, but the group and the build
  // can still be prepared; only the final send to Apple waits for it.
  if (review.contactPhone) await api('PATCH', `/v1/betaAppReviewDetails/${rd.id}`, { type: 'betaAppReviewDetails', id: rd.id, attributes: review });
  say(`Reviewer information: ${review.contactPhone ? 'saved' : 'NOT saved (Apple needs a contact phone first)'} (contact phone ${review.contactPhone ? 'present' : 'MISSING'}, reviewer key ${REVIEW_KEY ? 'included' : 'MISSING'})`);

  // 3. The outside-testers group with a public link.
  const groups = (await api('GET', `/v1/apps/${app.id}/betaGroups?limit=200`)).data;
  let group = groups.find((g) => g.attributes.name === GROUP_NAME);
  if (!group) {
    group = (await api('POST', '/v1/betaGroups', { type: 'betaGroups', attributes: { name: GROUP_NAME, feedbackEnabled: true }, relationships: { app: { data: { type: 'apps', id: app.id } } } })).data;
    say(`Group "${GROUP_NAME}": created`);
  } else say(`Group "${GROUP_NAME}": exists`);
  if (!group.attributes.publicLinkEnabled) {
    group = (await api('PATCH', `/v1/betaGroups/${group.id}`, { type: 'betaGroups', id: group.id, attributes: { publicLinkEnabled: true, publicLinkLimitEnabled: false, feedbackEnabled: true } })).data;
  }
  say(`Public link: ${group.attributes.publicLink || '(Apple shows it once a build is approved for outside testers)'}`);

  // 4. The build.
  if (!BUILD) { say('No build named in ios/BETA_TESTING; stopping after setup.'); return; }
  const build = (await api('GET', `/v1/builds?filter[app]=${app.id}&filter[version]=${BUILD}`)).data[0];
  if (!build) throw new Error(`Build ${BUILD} is not in App Store Connect yet (Apple may still be processing it)`);
  say(`Build ${BUILD}: ${build.attributes.processingState}${build.attributes.expired ? ' (expired)' : ''}`);
  if (build.attributes.processingState !== 'VALID') throw new Error(`Build ${BUILD} is not ready yet (${build.attributes.processingState}); run again when it is`);

  const bl = (await api('GET', `/v1/builds/${build.id}/betaBuildLocalizations`)).data.find((l) => l.attributes.locale === 'en-US');
  if (bl) await api('PATCH', `/v1/betaBuildLocalizations/${bl.id}`, { type: 'betaBuildLocalizations', id: bl.id, attributes: { whatsNew: WHAT_TO_TEST } });
  else await api('POST', '/v1/betaBuildLocalizations', { type: 'betaBuildLocalizations', attributes: { locale: 'en-US', whatsNew: WHAT_TO_TEST }, relationships: { build: { data: { type: 'builds', id: build.id } } } });
  say('What to test: set');

  const inGroup = (await api('GET', `/v1/betaGroups/${group.id}/relationships/builds?limit=200`)).data.some((b) => b.id === build.id);
  if (!inGroup) await api('POST', `/v1/betaGroups/${group.id}/relationships/builds`, [{ type: 'builds', id: build.id }]);
  say(`Build ${BUILD} in "${GROUP_NAME}": yes`);

  await internalTesters(app, build);

  if (!SUBMIT) { say('submit: no — not sent to Apple.'); return; }
  const existing = await api('GET', `/v1/builds/${build.id}/betaAppReviewSubmission`).catch(() => ({ data: null }));
  if (existing.data) { say(`Apple tester check: already sent (${existing.data.attributes.betaReviewState})`); return; }
  if (!review.contactPhone) throw new Error('Apple needs a contact phone number before the tester check; add REVIEW_CONTACT_PHONE');
  const sub = (await api('POST', '/v1/betaAppReviewSubmissions', { type: 'betaAppReviewSubmissions', relationships: { build: { data: { type: 'builds', id: build.id } } } })).data;
  say(`Apple tester check: sent (${sub.attributes.betaReviewState}). Apple usually answers within a day.`);
}

main().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
