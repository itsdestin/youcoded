// Permission model. Shared: main evaluates; the renderer displays mode labels and the Always-allow warning.
type PermissionAction = 'allow' | 'ask' | 'deny';

// Session-level mode for NATIVE sessions, real state owned by NativeSessionHost (CC's PermissionMode is PTY-scraped).
export type NativePermissionMode = 'ask' | 'auto-edit' | 'plan' | 'full-auto';
/** A mode that can change things. 'plan' is not one: it reads under the mode the chat goes back to
 *  and refuses the rest (permission-engine.ts planRefusal). */
export type WorkingPermissionMode = Exclude<NativePermissionMode, 'plan'>;

export interface PermissionRule {
  /** Tool name or '*'; also the synthetic subjects 'doom_loop' | 'max_steps' | 'external_directory'. */
  tool: string;
  /** Glob over the SUBJECT (Bash: command string; file tools: relative path). Absent = matches any. */
  pattern?: string;
  action: PermissionAction;
  /** How `pattern` is compared. ABSENT MEANS 'glob': deny-list and mode/preset rules rely on it; only remembered
   *  rules set it. A field rather than escaping '*', because a backslash syntax would break Windows paths. */
  match?: 'exact' | 'glob' | 'safe-readonly' | 'download-host' | 'folder';
  // 'download-host': pattern `curl github.com`, one plain curl/wget download from that site (download-host.ts).
  // 'folder': Edit/Write, pattern a project-relative folder ('.' = project), files directly in it (edit-grants.ts).
  // 'safe-readonly': no pattern; ruleMatches checks safe-readonly-commands.ts. Only rulesForMode creates it.
  /** The specialist agentType this rule is scoped to; absent = the root session's own grant. Part of rule identity
   *  everywhere. On the base type because buildDecide filters by it, so a specialist's grant cannot leak. */
  specialist?: string;
}

/** A rule read off disk, in the semantics it was written with.
 *
 *  WHY: match-less remembered rules store the raw exact command or path; globbed, `rm *.tmp` becomes a wildcard
 *  grant nobody asked for. Reading them as 'exact' only ever ALLOWS LESS.
 *  REMEMBERED rules only: a deny-list or mode rule has no `match` on purpose. */
export function normalizeRule<T extends PermissionRule>(rule: T): T {
  return rule.match ? rule : { ...rule, match: 'exact' };
}

/** Rule identity: (tool, pattern, action, match, specialist). Collapsing `match` or `specialist` would revoke or
 *  satisfy the wrong grant. `grantedAt` is excluded so re-approving is not a new grant. Both sides are normalized,
 *  so a rule straight off disk equals the same rule read through PermissionStore. */
export function sameRule(a: PermissionRule, b: PermissionRule): boolean {
  const x = normalizeRule(a);
  const y = normalizeRule(b);
  return x.tool === y.tool && x.pattern === y.pattern && x.action === y.action &&
    x.match === y.match && x.specialist === y.specialist;
}

/** The ONE bucket key in permissions.json that is not a project folder. It contains a SPACE, which nativeStoreSlug
 *  always turns into '-', so no real folder can collide with it. */
export const CROSS_PROJECT_SLUG = 'all projects';

/** True for a remembered rule that applies in EVERY project.
 *
 *  For a hire, the Task SUBJECT is the grant width (tools/task.ts): a user-folder specialist gets
 *  `${charter}:file:${id}@${fp}`, with no work dir. A project's own helper is `${charter}:${workDir}:file:…` and
 *  must never travel. Read the pattern, not a separate flag that would need persisting and could disagree. */
export function isCrossProjectRule(rule: Pick<PermissionRule, 'tool' | 'pattern'>): boolean {
  // The Full Auto admin choice is install-wide.
  return (rule.tool === 'AdminFullAuto' && rule.pattern === undefined)
    || (rule.tool === 'Task' && /^(read-only|read-write):file:/.test(rule.pattern ?? ''));
}

/** A remembered rule as STORED, with provenance the engine never reads. Old rules have no `grantedAt`. */
export interface StoredRule extends PermissionRule {
  /** ISO-8601. Absent on pre-existing rules. */
  grantedAt?: string;
}

/** One project's slice of permissions.json. `cwd` is absent on old entries: the slug turns ':', '\', '/' and spaces
 *  all into '-', so the path is not recoverable. That is why removal keys by slug. */
export interface StoredProject {
  slug: string;
  cwd?: string;
  rules: StoredRule[];
}

export interface PermissionDecision {
  action: PermissionAction;
  /** Explicit remembered admin consent, evaluated against the current mode. Never a mode baseline. */
  passwordlessAdminAllowed?: boolean;
  /** The person approved this whole literal command, not merely its admin step. */
  passwordlessAdminExact?: boolean;
  /** The winning rule is from the destructive deny-list: drives the "Always allow" warning. */
  denyListed: boolean;
  /** Set only when a saved "downloads from <website>" rule allowed a link-following download: run it guarded
   *  (download-guard.ts). Never set for a Yes from the person, an exact grant or a mode. */
  downloadGuard?: { host: string };
  /** Model-facing refusal detail, replacing the generic "blocked by a permission rule": a weak specialist that is
   *  not told why retries until its step budget runs out. */
  message?: string;
}

// The destructive deny-list: configuration, in every mode baseline (Full-auto included). 'ask', not 'deny', so an
// explicit remembered user rule wins. Each pattern has a '* …' compound variant because the matcher anchors ^…$
// (`cd repo && git push`). Over-matching only asks, so it fails safe.
export const DESTRUCTIVE_DENY_LIST: PermissionRule[] = [
  { tool: 'Bash', pattern: 'rm *', action: 'ask' },
  { tool: 'Bash', pattern: '* rm *', action: 'ask' },
  { tool: 'Bash', pattern: 'rmdir *', action: 'ask' },
  { tool: 'Bash', pattern: '* rmdir *', action: 'ask' },
  { tool: 'Bash', pattern: 'del *', action: 'ask' },
  { tool: 'Bash', pattern: '* del *', action: 'ask' },
  { tool: 'Bash', pattern: 'git push*', action: 'ask' },
  { tool: 'Bash', pattern: '* git push*', action: 'ask' },
  { tool: 'Bash', pattern: 'git reset --hard*', action: 'ask' },
  { tool: 'Bash', pattern: '* git reset --hard*', action: 'ask' },
  { tool: 'Bash', pattern: 'sudo *', action: 'ask' },
  { tool: 'Bash', pattern: '* sudo *', action: 'ask' },
  { tool: 'Bash', pattern: 'format *', action: 'ask' },
  { tool: 'Bash', pattern: '* format *', action: 'ask' },
];

/** Mode baselines. Local reads, TodoWrite and the web pair never prompt (except WebFetch in Ask first, once per
 *  website). Later layers (deny-list, remembered rules) still override: last match wins. */
export function rulesForMode(mode: NativePermissionMode): PermissionRule[] {
  const alwaysAllowed: PermissionRule[] = [
    { tool: 'Read', action: 'allow' },
    { tool: 'Glob', action: 'allow' },
    { tool: 'Grep', action: 'allow' },
    { tool: 'TodoWrite', action: 'allow' },
    { tool: 'WebFetch', action: 'allow' },
    { tool: 'WebSearch', action: 'allow' },
    // Skill opens one file from a catalog the app advertised; whatever it instructs is gated by those tools.
    { tool: 'Skill', action: 'allow' },
    // ModelSearch reads public catalog metadata only.
    { tool: 'ModelSearch', action: 'allow' },
    // Names files to look at; the viewer's own read guards apply on open.
    { tool: 'SendUserFile', action: 'allow' },
    // Only names links; opening goes through shell.openExternal's scheme allowlist at click time.
    { tool: 'SendUserLink', action: 'allow' },
    // ProposeAutomation (2026-11-14, pages-finish step 4) saves and runs nothing: it shows the person a
    // popup with the automation to check, and only their Turn on there saves it. Nothing to ask about.
    { tool: 'ProposeAutomation', action: 'allow' },
    // Reading the person's own pages, pre-approved as for Claude Code. UpdatePageData is left to ask.
    { tool: 'mcp__youcoded-pages__ListPages', action: 'allow' },
    { tool: 'mcp__youcoded-pages__ReadPageData', action: 'allow' },
    // The Browser (2026-10-13): never asked HERE in any mode — the Browser asks
    // the person with its own card (site permission, final steps, home-network
    // addresses), the SAME rules for native and Claude Code sessions. Gating it
    // here too would double-ask and make the two session kinds behave differently
    // (design review 1 #1; spec docs/archive/specs/2026-10-13-assistant-browser-design.md).
    // Only words on this conversation's light. Nothing to ask about, in any mode.
    { tool: 'NotifyUser', action: 'allow' },
    // The Browser asks with its own card (site, final steps, home network), the same for native and Claude Code.
    // Gating it here too would double-ask.
    { tool: 'BrowserNavigate', action: 'allow' },
    { tool: 'BrowserHistory', action: 'allow' },
    { tool: 'BrowserZoom', action: 'allow' },
    { tool: 'BrowserSnapshot', action: 'allow' },
    { tool: 'BrowserAct', action: 'allow' },
    { tool: 'BrowserScreenshot', action: 'allow' },
    { tool: 'BrowserTabs', action: 'allow' },
    { tool: 'BrowserWait', action: 'allow' },
    { tool: 'BrowserAskUser', action: 'allow' },
    // Media: the media card (money, maker, price) is the one ask.
    { tool: 'make_picture', action: 'allow' },
    { tool: 'make_sound', action: 'allow' },
    { tool: 'make_video', action: 'allow' },
    // The Bash companions read a log the session owns or stop a command it started.
    { tool: 'BashOutput', action: 'allow' },
    { tool: 'KillShell', action: 'allow' },
    // Comments: asked only before changing them on Word/Excel files. Reading is free.
    { tool: 'ReadFileComments', action: 'allow' },
    // Comment-mutation tools allow by default: a text/code comment only touches the `.youcoded/comments/` sidecar.
    // The 'ask' case below appends later (last-match-wins) rules for Word/Excel targets; auto-edit and full-auto
    // add none, matching Edit/Write.
    { tool: 'ReplyToComment', action: 'allow' },
    { tool: 'ResolveComment', action: 'allow' },
    { tool: 'ReopenComment', action: 'allow' },
    { tool: 'AddComment', action: 'allow' },
    { tool: 'MoveComment', action: 'allow' },
  ];
  // Built-in read-only shell commands never ask. Placed right after the blanket ask so the deny-list and remembered
  // rules still win. Not needed in full-auto.
  const readOnlyShell: PermissionRule[] = [{ tool: 'Bash', match: 'safe-readonly', action: 'allow' }];
  switch (mode) {
    // The engine passes the mode planning goes back to; 'plan' itself gets the narrowest rules.
    case 'plan':
    case 'ask':
      return [{ tool: '*', action: 'ask' }, ...readOnlyShell, ...alwaysAllowed,
        // Ask first only: ask the first time per website (WebFetch's subject is the site, site-key.ts). Overrides the
        // allow above; a remembered "Always allow" for one site beats it. WebSearch has no address and stays free.
        { tool: 'WebFetch', action: 'ask' },
        // A Word/Excel comment mutation writes into the file's own bytes, i.e. it is an edit, which this mode asks
        // for. Later (last-match-wins) rules override the allow above for *.docx/*.xlsx (case-insensitive, any path
        // form; permission-engine.test.ts). A remembered "Always allow" for one file still wins.
        { tool: 'ReplyToComment', pattern: '*.docx', action: 'ask' },
        { tool: 'ReplyToComment', pattern: '*.xlsx', action: 'ask' },
        { tool: 'ResolveComment', pattern: '*.docx', action: 'ask' },
        { tool: 'ResolveComment', pattern: '*.xlsx', action: 'ask' },
        { tool: 'ReopenComment', pattern: '*.docx', action: 'ask' },
        { tool: 'ReopenComment', pattern: '*.xlsx', action: 'ask' },
        { tool: 'AddComment', pattern: '*.docx', action: 'ask' },
        { tool: 'AddComment', pattern: '*.xlsx', action: 'ask' },
        { tool: 'MoveComment', pattern: '*.docx', action: 'ask' },
        { tool: 'MoveComment', pattern: '*.xlsx', action: 'ask' },
      ];
    case 'auto-edit':
      return [{ tool: '*', action: 'ask' }, ...readOnlyShell, ...alwaysAllowed,
        { tool: 'Edit', action: 'allow' }, { tool: 'Write', action: 'allow' },
        // Delegating grants a specialist nothing beyond what this mode already grants the parent. Not in
        // `alwaysAllowed`: under 'ask', the Task call is where the user consents (permissionSubject in tools/task.ts).
        { tool: 'Task', action: 'allow' },
        // The allow above would also cover a specialist defined by a file some repo shipped, with no consent card.
        // Last match wins, so this narrower rule asks; ':file:' appears only in file-defined subjects.
        { tool: 'Task', pattern: '*:file:*', action: 'ask' }];
    case 'full-auto':
      return [{ tool: '*', action: 'allow' }];
  }
}
