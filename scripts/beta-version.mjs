const stableVersion = /^(?:v)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Resolve one workflow's beta identity without changing releases or repository state. */
export async function resolveBetaVersion({ github, context, base = '' }) {
  const { data: run } = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: context.runId });
  // WHY: use the ORIGINAL run creation time, not now. Retrying an old build after
  // another release must reproduce its original version (and signing manifest).
  let latest;
  for (let page = 1; ; page++) {
    const { data: releases } = await github.rest.repos.listReleases({ ...context.repo, per_page: 100, page });
    for (const release of releases) {
      const match = stableVersion.exec(release.tag_name);
      if (!match || release.draft || release.prerelease || !release.published_at || release.published_at > run.created_at) continue;
      const version = match.slice(1).map(Number);
      if (!latest || compare(version, latest.version) > 0) latest = { ...release, version };
    }
    if (releases.length < 100) break;
  }
  if (!latest) throw new Error('No published official release exists before this build.');
  // A beta previews the next PATCH: numbered as the next minor, a small release would sort below its
  // own beta and never reach beta testers.
  const next = [latest.version[0], latest.version[1], latest.version[2] + 1];
  const nextPrefix = `${next.join('.')}-beta`;
  const prefix = base.trim() || nextPrefix;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta$/.exec(prefix);
  if (!match) throw new Error('Beta prefix must be X.Y.Z-beta (without a build number).');
  if (compare(match.slice(1).map(Number), latest.version) <= 0) {
    throw new Error(`Beta prefix must sort above official release ${latest.version.join('.')}.`);
  }
  // WHY: reusing a future prefix after another official release would reset its
  // number and stamp two different builds with the same version. One release
  // cycle owns exactly one next-patch prefix, even for explicit input.
  if (prefix !== nextPrefix) throw new Error(`Use the next beta prefix ${nextPrefix}, or leave base blank.`);

  // WHY count from the LATEST official release: every release now changes the prefix
  // (1.3.3 → 1.3.4-beta, 1.3.4 → 1.3.5-beta), so each release starts its own count at 1.
  const lineStart = latest;

  // run_number never resets, so subtract the last run before the official release. versionCode stays
  // monotonic.
  const { data: history } = await github.rest.actions.listWorkflowRuns({
    ...context.repo, workflow_id: run.workflow_id, created: `<${lineStart.published_at}`, per_page: 1,
  });
  // WHY: a workflow created after the release legitimately has no preceding run.
  const baseline = history.workflow_runs[0]?.run_number ?? 0;
  // A missing run at or after the baseline would hand out a version twice, so those must all be there.
  // Only those: GitHub drops run records by age, so a lifetime count can never stay complete.
  const { data: since } = await github.rest.actions.listWorkflowRuns({
    ...context.repo, workflow_id: run.workflow_id, created: `>=${lineStart.published_at}`, per_page: 1,
  });
  if (since.total_count !== (since.workflow_runs[0]?.run_number ?? baseline) - baseline) {
    throw new Error('Cannot safely number this beta: workflow history since the last release is incomplete.');
  }
  const number = run.run_number - baseline;
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid beta run baseline.');
  return `${prefix}.${number}`;
}
