/**
 * Preconditions.
 *
 * Every gate is executable and returns a verdict with a reason. Gates are hard
 * stops, not warnings. Several of these exist because of specific incidents
 * during 0.88; the comments name them so nobody removes a gate thinking it is
 * theoretical.
 */

import {parseVersion, isPrerelease, seriesOf, compareVersions} from './version.mjs';
import {hermesOverview, hermesChoice} from './release-state.mjs';
import {reportPassed} from './release-test.mjs';
import {classifyFailure, FLAKE_SIGNATURES, STRUCTURAL_SIGNATURES} from './ci-failures.mjs';

export {classifyFailure, FLAKE_SIGNATURES, STRUCTURAL_SIGNATURES};

const PASS = detail => ({ok: true, detail});
const FAIL = detail => ({ok: false, detail});

/**
 * Surfaces where a change can break a consumer who does not touch their code.
 *
 * Derived from what actually broke 0.88, not from a guess. Both real breaks
 * (#57879, #58063) changed the codegen generators or parsers, which is what RN
 * emits or accepts for third-party specs. An annotation check alone would have
 * missed #58063, which carried no [BREAKING] tag.
 *
 * `removalOnly` surfaces flag only when lines are deleted, since adding to a
 * public surface is additive and safe. Without that, every additive pick trips
 * the gate and people learn to skip it.
 */
export const BREAKING_SURFACES = [
  {
    id: 'codegen-contract',
    match: /^packages\/react-native-codegen\/src\/(generators|parsers)\//,
    ignore: /__tests__|__test_fixtures__|__snapshots__/,
    removalOnly: false,
    why: 'changes what codegen emits or accepts for third-party specs, per generator target',
  },
  {
    id: 'cxx-api-snapshot',
    match: /^scripts\/cxx-api\/api-snapshots\//,
    removalOnly: true,
    why: 'removes entries from the exported C++ API surface',
  },
  {
    id: 'public-types',
    match: /(types_DEPRECATED\/|ReactNativeApi\.d\.ts$|index\.js\.flow$)/,
    removalOnly: true,
    why: 'removes from the public type surface',
  },
  {
    id: 'version-floor',
    match: /(libs\.versions\.toml$|\.podspec$)/,
    removalOnly: true,
    why: 'moves a dependency or platform floor that consumers resolve against',
  },
];

/** Surfaces a candidate touches that could break a consumer. Evidence, not a verdict. */
export function breakingSurfaces(files) {
  const hits = [];
  for (const s of BREAKING_SURFACES) {
    const matched = (files ?? []).filter(
      f => s.match.test(f.f) && !(s.ignore && s.ignore.test(f.f)) && (!s.removalOnly || f.d > 0),
    );
    if (matched.length) {
      hits.push({id: s.id, why: s.why, files: matched.map(f => f.f)});
    }
  }
  return hits;
}

/** True only for a real annotation, never the changelog template. */
export function hasBreakingTag(message) {
  const withoutComments = String(message ?? '').replace(/<!--[\s\S]*?-->/g, '');
  return [...withoutComments.matchAll(/\[([^\]]*)\]/g)].some(
    m => !m[1].includes('|') && /^\s*BREAKING\s*$/i.test(m[1]),
  );
}

export const gates = {
  ciGreen(state) {
    // Without a branch tip there is nothing to attribute runs to. branchTip is
    // fetched with allowFail, so a transient `git ls-remote` blip returns null,
    // the tip filter then empties the CI list and this gate used to report
    // "0 workflow(s) green". Three silent stages ending in a false green.
    if (!state.branchTip) {
      // During a branch cut the branch legitimately does not exist yet, so
      // saying "re-run, probably transient" sends the captain chasing a
      // non-problem. Name the real reason for the shape they are in.
      return FAIL(
        state.shape === 'branch-cut'
          ? `${state.branch} does not exist yet, so there is no CI to check. ` +
              'Create the branch first, then re-run to pick up its first builds'
          : 'could not resolve the branch tip, so CI cannot be attributed to a commit. ' +
              'Re-run: this is usually a transient git ls-remote failure, not a green branch',
      );
    }
    // No runs is not the same as no failures.
    if (!state.ci || state.ci.length === 0) {
      return FAIL(
        `no CI runs found for ${state.branchTip.slice(0, 11)}, so CI cannot be confirmed green. ` +
          'Check the runs exist before releasing, this is not the same as passing',
      );
    }
    const red = state.ci.filter(r => r.conclusion === 'failure');
    const running = state.ci.filter(r => r.status !== 'completed');
    if (running.length) {
      return FAIL(`CI still running: ${running.map(r => r.workflow).join(', ')}`);
    }
    const stale = state.staleRed ?? [];
    if (!red.length && stale.length) {
      return FAIL(
        `tip is green but ${stale.length} workflow(s) are red on an earlier commit and have not re-run: ` +
          stale.map(s2 => `${s2.workflow} (${s2.sha})`).join('; ') +
          '. Path-filtered workflows skip commits that do not touch their paths, so this is still red.',
      );
    }
    if (!red.length) {
      return PASS(`${state.ci.length} workflow(s) green on ${state.branchTip?.slice(0, 11)}`);
    }
    // A red run whose jobs GitHub would not serve cannot be classified, and
    // "failing: " with an empty list reads like a formatting glitch rather
    // than a gap in what we know.
    const blind = red.filter(r => r.jobsUnavailable);
    if (blind.length) {
      return FAIL(
        `${blind.map(r => r.workflow).join(', ')} failed and GitHub would not serve the job list, ` +
          'so the failure cannot be classified. Open the run in the browser before proceeding',
      );
    }
    // Fixtures recorded before failures existed carry only failedJobs.
    const failures = red.flatMap(r => (r.failures?.length ? r.failures : (r.failedJobs ?? []).map(job => ({job, kind: 'unknown'}))));
    const flakes = failures.filter(f => f.kind === 'flake');
    const rest = failures.filter(f => f.kind !== 'flake');
    const parts = [];
    if (flakes.length) {
      parts.push(`known flake, re-run the failed jobs (${red.filter(r => (r.failures ?? []).some(f => f.kind === 'flake')).map(r => `gh run rerun ${r.runId} --failed`).join('; ')}): ${flakes.map(f => `${f.job} (${f.id})`).join(', ')}`);
    }
    if (rest.length) {
      parts.push(`${rest.map(f => f.job + (f.kind === 'structural' ? ` (structural: ${f.reason})` : '')).join(', ')}. Classify ${rest.length === 1 ? 'it' : 'each'} before proceeding, do not blanket-retry`);
    }
    return FAIL(`failing: ${parts.join('. ')}`);
  },

  noOpenPicks(state) {
    // A pick aimed at a different version is a decision, not an omission.
    // Anything untargeted still blocks: an untriaged request is exactly what
    // this gate exists to catch.
    const deferred = state.openPicks.filter(
      p => p.targetRelease && p.targetRelease !== state.proposedNext,
    );
    // Already on the branch: the only thing left is closing it, which the
    // cut-picks and pick steps do. #1492 was in the 0.89 cut and still open.
    const landed = new Set((state.pickCandidates ?? []).filter(c => c.landed).map(c => c.number));
    const outstanding = state.openPicks.filter(
      p => (!p.targetRelease || p.targetRelease === state.proposedNext) && !landed.has(p.number),
    );
    const onBranch = state.openPicks.filter(p => landed.has(p.number));
    const note =
      (deferred.length ? ` ${deferred.length} deferred: ${deferred.map(p => `#${p.number}->${p.targetRelease}`).join(', ')}` : '') +
      (onBranch.length ? ` Already on ${state.branch}, close: ${onBranch.map(p => `#${p.number}`).join(', ')}.` : '');

    if (!outstanding.length) {
      return PASS(`no pick requests outstanding for ${state.proposedNext}.${note}`);
    }
    return FAIL(
      `open picks: ${outstanding.map(p => `#${p.number}`).join(', ')}. ` +
        'Action each or set its Target Release on the board to the version it is really going into.' +
        note,
    );
  },

  /**
   * create-release.yml guards publishing behind `if:` on branch shape and tag
   * absence. A failed guard produces a GREEN run that did nothing, so these are
   * checked up front rather than inferred from the run conclusion afterwards.
   */
  branchShape(state) {
    return /^0\.\d+-stable$/.test(state.branch)
      ? PASS(`${state.branch} matches the release-branch pattern`)
      : FAIL(`${state.branch} does not match ^0\\.[0-9]+-stable$, the workflow would silently skip`);
  },

  /** A branch cut needs a real SHA for main, never a placeholder. */
  mainResolved(state) {
    // Nothing to resolve once the branch exists: the cut already happened and
    // this step is a no-op on the resuming pass.
    if (state.branchTip) {
      return PASS(`${state.branch} already exists, nothing to cut`);
    }
    return /^[0-9a-f]{40}$/.test(state.mainTip ?? '')
      ? PASS(`main is at ${state.mainTip.slice(0, 11)}`)
      : FAIL(
          'could not resolve the tip of main, so the branch would be created from a placeholder. ' +
            'Re-run: this is usually a transient git ls-remote failure',
        );
  },

  tagFree(state) {
    // Distinguish "already shipped" from "half shipped". Both fail, but the
    // remedy is opposite: one means pick the next version, the other means
    // finish the publish that already started.
    if (state.halfReleased) {
      return FAIL(
        `v${state.proposedNext} is tagged but ${state.proposedNext} is NOT on npm, so the release is half done. ` +
          'Re-run the Publish to npm run for that tag rather than re-triggering Create release. ' +
          'See reference/field-notes.md on resuming a half-published release',
      );
    }
    return state.tagExistsForNext
      ? FAIL(`v${state.proposedNext} already exists, the workflow would silently skip`)
      : PASS(`v${state.proposedNext} is free`);
  },

  /**
   * The workflow's dry-run input defaults to TRUE. Forgetting it produces a
   * green run that publishes nothing.
   */
  dryRunExplicit(_state, {workflowDryRun}) {
    return workflowDryRun === false
      ? PASS('workflow dry-run input explicitly false')
      : FAIL('workflow dry-run input must be explicitly false, it defaults to true');
  },

  /**
   * `latest` belongs to the newest stable line, never to an RC.
   *
   * A stable release used to pass here without `--latest`, with only a "confirm
   * that is intended" note. The 0.88.0 plan would have published the new minor
   * with `is-latest-on-npm=false`, leaving every install on 0.87.
   */
  distTagCorrect(state, {isLatest}) {
    const next = parseVersion(state.proposedNext ?? '');
    if (!next) {
      return FAIL('no next version resolved');
    }
    if (isPrerelease(next)) {
      return isLatest
        ? FAIL(`${state.proposedNext} is a prerelease and must not take the latest tag`)
        : PASS('prerelease going to next');
    }
    const latestRaw = state.distTags?.latest ?? null;
    const latest = parseVersion(latestRaw ?? '');
    if (!latest) {
      return FAIL('could not read the npm latest tag, so cannot tell whether this release should take it');
    }
    const newest = compareVersions(next, latest) > 0;
    if (newest && !isLatest) {
      return FAIL(
        `${state.proposedNext} is newer than latest=${latestRaw} and must take the latest tag. Re-run with --latest.`,
      );
    }
    if (!newest && isLatest) {
      return FAIL(
        `${state.proposedNext} is not newer than latest=${latestRaw}, taking latest would move installs backwards. Drop --latest.`,
      );
    }
    return PASS(
      isLatest
        ? `stable release taking latest from ${latestRaw}`
        : `patch on an older line, latest stays ${latestRaw}`,
    );
  },

  /**
   * The summary said "REQUIRES manual release testing" and nothing checked it,
   * so a run could publish a golden RC nobody had tested. The copilot's own
   * test pass files a Test Report whose marker names the version and branch
   * tip it tested. A push after the pass means the artifacts changed, so a
   * report for an older tip does not count. The captain can still vouch for a
   * pass with --manual-tested, after reading the report.
   */
  /**
   * The template ships with every publish, from its own repo, so a React
   * Native bump does not reach it by itself. 0.89.0-rc.0 shipped its template
   * on Kotlin 2.2.0 and targetSdk 36 while React Native was on 2.3.21 and 37,
   * and the template check still passed because the mismatch builds.
   */
  templateInSync(state, {templateDriftOk} = {}) {
    let drift = state.templateDrift;
    if (drift === undefined) {
      return PASS('template not compared (no source for it)');
    }
    if (drift === null) {
      return FAIL(`could not read the template's or ${state.branch}'s Android versions. Compare react-native-community/template@${state.branch} template/android/build.gradle with packages/react-native/gradle/libs.versions.toml by hand`);
    }
    // A prerelease CLI is expected while the series is in RCs: the CLI team
    // publishes its major for the .0. It only blocks the stable release.
    const stable = !String(state.proposedNext ?? '').includes('-');
    const cliNote = drift.filter(d => d.prerelease && !stable).map(d => ` (the template still pins ${d.key} ${d.template}, which must be stable before ${state.series}.0)`).join('');
    const blocking = drift.filter(d => !d.prerelease || stable);
    if (!blocking.length) {
      return PASS(`template@${state.branch} matches React Native's Android versions${cliNote}`);
    }
    drift = blocking;
    const list = drift.map(d => (d.prerelease ? `${d.key} ${d.template} (needs ${d.rn})` : `${d.key} ${d.template} (React Native ${d.rn})`)).join(', ');
    if (templateDriftOk) {
      return PASS(`captain accepted the template drift: ${list}`);
    }
    return FAIL(
      `template@${state.branch} disagrees with React Native: ${list}. ` +
        'Bump the template on main and pick it to the template branch, or re-run with --template-drift-ok if the difference is intended.',
    );
  },

  manualTestingDone(state, {manualTested}) {
    const needs = state.schedule?.needsManualTesting;
    if (needs === false) {
      return PASS(`${state.proposedNext} needs no manual testing`);
    }
    if (manualTested) {
      return PASS(`captain confirmed the manual test pass for ${state.proposedNext}`);
    }
    const report = state.testReport;
    const m = report?.marker;
    if (m && m.version === state.proposedNext) {
      const tip = String(state.branchTip ?? '');
      if (!tip || !String(m.sha).startsWith(tip.slice(0, 11))) {
        return FAIL(
          `the Test Report (#${report.number}) is for ${String(m.sha).slice(0, 11)} but ${state.branch} is now at ${tip.slice(0, 11) || 'unknown'}. ` +
            `Re-run the test pass on the new tip: node scripts/release-test.mjs run ${state.proposedNext}`,
        );
      }
      if (reportPassed(m)) {
        return PASS(`test pass for ${state.proposedNext} passed all ${m.summary.pass.length} cases (#${report.number})`);
      }
      const s = m.summary ?? {};
      const open = [
        ...(s.fail ?? []).map(id => `${id} failed`),
        ...(s.pending ?? []).map(id => `${id} not confirmed`),
        ...(s.skipped ?? []).map(id => `${id} not run`),
      ];
      return FAIL(
        `the test pass for ${state.proposedNext} did not pass (#${report.number}): ${open.join(', ')}. ` +
          'Fix and re-run it, or re-run with --manual-tested after reviewing the report.',
      );
    }
    return FAIL(
      needs === true
        ? `${state.proposedNext} requires a test pass. Run it: node scripts/release-test.mjs run ${state.proposedNext}, confirm each screenshot, then file it with the test step. Or re-run with --manual-tested after a manual pass.`
        : `cannot tell whether ${state.proposedNext} needs manual testing. Confirm with the captain, then re-run with --manual-tested.`,
    );
  },

  /**
   * A [BREAKING] annotation, ignoring the changelog template.
   *
   * PR bodies carry `[ANDROID|GENERAL|IOS|INTERNAL] [BREAKING|ADDED|...]` as a
   * fill-in-the-blank comment. Matching that produced a false positive on a
   * plain androidx patch bump, so brackets containing a pipe do not count and
   * HTML comments are stripped first.
   */
  hermesCurrent(state) {
    const h = state.hermesUnreleased;
    if (h == null) {
      return FAIL('could not determine whether the pinned Hermes tag is current');
    }
    if (!h.resolved) {
      return FAIL(`could not compare ${h.tag} against ${h.branch} on meta/hermes`);
    }
    // Version bumps are plumbing for the next cut, not work awaiting release.
    const payload = h.commits.filter(c => !c.versionBump);
    const ex = state.hermesException;
    // Two RN series can share a Hermes line: 260318099.0.6 to .0.9 were cut for
    // 0.89 while 0.88 stayed on .0.5. So a newer release on the line is a
    // question for the captain, and a recorded decision naming it answers it.
    const keptPin = h.pinBehind && ex?.declinedRelease === h.latestReleased;
    // A newer Hermes is already released and the branch does not pin it. That
    // needs a pin bump whatever the branch carries beyond it.
    if (h.pinBehind && !keptPin) {
      return FAIL(
        `${state.branch} pins ${h.pinned} but ${h.latestReleased} is already released. Pin ${h.latestReleased}, or cut a new release if the ` +
          `${payload.length} commit(s) beyond it are needed. If ${h.latestReleased} was cut for another series and this one stays on ${h.pinned}: ` +
          `node scripts/cli.mjs hermes-skip --series ${state.series} --reason "<why>".`,
      );
    }
    if (payload.length === 0) {
      if (keptPin) {
        return PASS(
          `${state.branch} stays on ${h.pinned}, not ${h.latestReleased}, deliberately: ${ex.decision}. ` +
            `Reviewed by ${ex.reviewedBy} on ${ex.reviewedOn}.`,
        );
      }
      const bumps = h.commits.length - payload.length;
      return PASS(
        `${h.tag} is current with ${h.branch}` +
          (bumps ? `, the only commit beyond it is the version bump for the next cut` : ''),
      );
    }
    const relands = payload.filter(c => c.reland);

    // A recorded decision covering every unreleased commit. It passes, but it
    // says so loudly: the branch really is ahead and the next captain needs to
    // know that was chosen rather than missed.
    if (ex && ex.unacknowledged.length === 0) {
      return PASS(
        `${payload.length} commit(s) ahead of ${h.tag}, deliberately: ${ex.decision}. ` +
          `Reviewed by ${ex.reviewedBy} on ${ex.reviewedOn}.`,
      );
    }
    // A partial exception is not an exception. New work landed after the
    // decision was taken and nobody has looked at it.
    const stale = ex
      ? ` A recorded exception covers the earlier commits but NOT ${ex.unacknowledged.join(', ')}, which landed after that decision and need their own.`
      : '';
    // Say what a dispatch would produce right now, not just that one is needed.
    const cutNote = h.wouldRecut
      ? ` NOTE: npm/hermes-compiler/package.json on ${h.branch} still reads ${h.inTreeVersion}, which is already released, so dispatching now would re-cut it. Land a version bump PR first; the stable ref is protected and rejects direct pushes.`
      : h.inTreeVersion
        ? ` A release dispatched now would cut ${h.inTreeVersion}.`
        : '';
    const ho = hermesOverview(h, state.hermesEvidence);
    return FAIL(
      `${payload.length} commit(s) on ${h.branch} are not in the latest release ${h.tag} (${ho.tally}): ` +
        ho.commits.map(c => `[${c.kind}${c.fromBody ? ', from its description' : ''}] ${c.sha} ${c.subject}${c.note ? ` (${c.note})` : ''}`).join('; ') +
        (relands.length
          ? `. ${relands.length} of these RE-LAND a previously backed-out change, which needs a human decision before pinning.`
          : '.') +
        ` ${hermesChoice(ho, {proposedNext: state.proposedNext, pinned: state.hermes?.pinned ?? h.tag})}` +
        stale +
        cutNote,
    );
  },

  /**
   * Assess pick CANDIDATES before they land.
   *
   * noBreakingChanges scans what is already on the branch, so on its own it can
   * only catch a breaking change after it has been picked and pushed. That is
   * how three of them reached 0.88.
   */
  picksNotBreaking(state) {
    if (!state.schedule.isNonBreaking) {
      return PASS(`${state.series} is a breaking release, no restriction on candidates`);
    }
    const cands = state.pickCandidates;
    if (cands == null) {
      return state.openPicks.length === 0
        ? PASS('no open picks to assess')
        : FAIL('could not resolve the open pick requests to commits, so they cannot be assessed');
    }

    // A pick request stays open until someone closes it, so an open issue can
    // already be on the branch. Its decision was made when it was picked; only
    // the bookkeeping is outstanding and re-assessing it as a candidate blocks
    // the release on a choice that was already taken.
    const landed = cands.filter(c => c.landed);
    const pending = cands.filter(c => !c.landed);

    const unresolved = pending.filter(c => c.resolved.length === 0);
    const annotated = pending.filter(c => c.resolved.some(r => hasBreakingTag(r.message)));

    if (annotated.length) {
      return FAIL(
        `${annotated.length} open pick(s) carry a [BREAKING] annotation and ${state.series} is non-breaking: ` +
          annotated.map(c => `#${c.number} ${c.title}`).join('; ') +
          '. Do not pick without a reviewed exception. See reference/breaking-changes.md',
      );
    }

    // The annotation is necessary but not sufficient: #58063 broke C++ codegen
    // consumers with no [BREAKING] tag at all. Inspect what the change touches.
    const touching = pending
      .map(c => ({
        c,
        hits: c.resolved.flatMap(r => breakingSurfaces(r.files)),
      }))
      .filter(x => x.hits.length);

    if (touching.length) {
      return FAIL(
        `${touching.length} open pick(s) touch a surface where a break would not be annotated: ` +
          touching
            .map(
              x =>
                `#${x.c.number} (${x.hits.map(h => `${h.id}: ${h.files.join(', ')}`).join('; ')})`,
            )
            .join('; ') +
          '. This is a trigger to inspect, not a verdict. Run the reachability test per generator ' +
          'target from reference/breaking-changes.md, then record the outcome.',
      );
    }
    if (unresolved.length) {
      return FAIL(
        `could not resolve ${unresolved.length} pick(s) to a commit, so they are unassessed: ` +
          unresolved.map(c => `#${c.number}`).join(', ') +
          '. Resolve them by hand before picking; an unassessed candidate is not a passing one.',
      );
    }
    const note = landed.length
      ? ` ${landed.length} already landed and only need closing: ${landed.map(c => `#${c.number}`).join(', ')}`
      : '';
    return PASS(
      `${pending.length} candidate(s) assessed: no [BREAKING] annotation and none touch a watched surface.` +
        note,
    );
  },

  /**
   * The Hermes stable branch must already name the version we intend to cut.
   * The workflow has no version input, so this is the only thing standing
   * between a dispatch and re-cutting a published version.
   */
  hermesReadyToCut(state) {
    const h = state.hermesUnreleased;
    if (h == null || !h.resolved) {
      return FAIL('could not read the Hermes branch state, so the cut target is unknown');
    }
    if (!h.inTreeVersion) {
      return FAIL(`could not read npm/hermes-compiler/package.json on ${h.branch}`);
    }
    if (h.wouldRecut) {
      return FAIL(
        `${h.branch} still names ${h.inTreeVersion}, which is already released. ` +
          'Land a version bump PR first; the stable ref is protected and rejects direct pushes.',
      );
    }
    // A release whose only content is the version bump is not a release.
    const payload = h.commits.filter(c => !c.versionBump);
    if (payload.length === 0) {
      return FAIL(
        `nothing to cut: the only commit beyond ${h.tag} is the version bump for the next release`,
      );
    }
    const relands = payload.filter(c => c.reland);
    return PASS(
      `${h.branch} names ${h.inTreeVersion} and carries ${payload.length} unreleased commit(s)` +
        (relands.length
          ? `, ${relands.length} of which RE-LAND a previously backed-out change and need a decision`
          : ''),
    );
  },

  /**
   * Whether a dispatch would publish at all. A guard naming the old repo gives
   * a green run that tagged and published nothing, and a repository.url that
   * names another repo fails npm's provenance check at the very end.
   */
  hermesPublishable(state) {
    const h = state.hermesUnreleased;
    if (!h?.resolved) {
      return FAIL('could not read the Hermes branch, so whether a dispatch would publish is unknown');
    }
    if (h.hostRepo == null || h.workflowGuards == null) {
      return PASS('repo checks not available from this source');
    }
    const problems = [];
    const wrong = [...new Set(h.workflowGuards.filter(r => r !== h.hostRepo))];
    if (!h.workflowGuards.length) {
      problems.push(`rn-build-hermes.yml on ${h.branch} has no repository guard to check, read it before dispatching`);
    }
    if (wrong.length) {
      problems.push(
        `rn-build-hermes.yml on ${h.branch} only publishes when github.repository == '${wrong.join("' or '")}', but the workflow runs in ${h.hostRepo}. ` +
          'The run would go green and skip set_release_type, create-tag, build_android and publish. Land a fix on the branch first',
      );
    }
    if (!h.repositoryUrl || !h.repositoryUrl.toLowerCase().includes(`github.com/${h.hostRepo.toLowerCase()}`)) {
      problems.push(
        `npm/hermes-compiler/package.json repository.url is ${h.repositoryUrl ?? 'missing'}, not ${h.hostRepo}. npm rejects a provenance publish whose repository does not match`,
      );
    }
    return problems.length
      ? FAIL(problems.join('. ') + '. npm\'s trusted publisher must also name this repo, which cannot be read from here: check it on npmjs.com.')
      : PASS(`${h.branch} publishes from ${h.hostRepo}: the workflow guard and repository.url both name it`);
  },

  hermesConsistent(state) {
    const {pinned, compiler, v1Tag} = state.hermes;
    if (!pinned || !compiler) {
      return FAIL(`could not read Hermes pins (version.properties=${pinned}, package.json=${compiler})`);
    }
    if (pinned !== compiler) {
      return FAIL(`Hermes mismatch: version.properties=${pinned} but package.json=${compiler}`);
    }
    // sdks/.hermesv1version is the tag from-source builds check out. A branch
    // without the file predates it, so its absence is not a mismatch.
    if (v1Tag != null && v1Tag !== `hermes-v${pinned}`) {
      return FAIL(
        `Hermes mismatch: sdks/.hermesv1version=${v1Tag} but the pin is ${pinned}. ` +
          `Builds of Hermes from source would check out ${v1Tag}. Set it to hermes-v${pinned} in the pin commit.`,
      );
    }
    return PASS(`Hermes pinned consistently at ${pinned}`);
  },

  /**
   * A non-breaking series must not carry [BREAKING]-annotated commits.
   *
   * This exists because #57879 shipped in 0.88.0-rc.0 while correctly annotated
   * [IOS] [BREAKING] and published in the changelog's Breaking section saying
   * modules would stop compiling. The annotation was right; nothing read it.
   */
  /**
   * An RC must carry something or the previous one was already golden.
   *
   * The golden RC is decided by content, not by a number. If nothing landed
   * since the last RC then that RC was the last one and the next action is
   * promote to stable, not another identical RC.
   *
   * This exists because 0.88.0-rc.5 was cut with nothing in it: the schedule
   * carried a fixed `expectedGoldenRc: 5`, the copilot reported "golden
   * assumed rc.5" and nothing checked whether rc.5 had any reason to exist.
   * It shipped 36 changed files, every one a version string. 0.88.0 should
   * have gone out that week instead.
   */
  rcHasContent(state) {
    if (state.shape !== 'rc') {
      return PASS(`not an RC cut (${state.shape})`);
    }
    // Lives under `schedule`, alongside the other derived timing signals.
    const since = state.schedule?.sinceLastRc;
    // No signal is not a green light: say so rather than passing silently.
    if (!since) {
      return PASS('cannot compare against the last RC, check by hand');
    }
    const {count, from} = since;
    if (count > 0) {
      return PASS(`${count} substantive commit(s) since ${from}`);
    }
    return FAIL(
      `nothing substantive landed since ${from}, so ${from} was the golden RC. ` +
        `Promote to stable instead: re-run with --shape promote. ` +
        `Cut another RC only if a critical fix still has to be picked.`,
    );
  },

  noBreakingChanges(state) {
    if (!state.schedule.isNonBreaking) {
      return PASS(`${state.series} is a breaking release, no restriction`);
    }
    const bc = state.breakingCommits;
    if (state.breakingBaseline == null) {
      return FAIL(
        `no baseline to scan ${state.branch} from, so [BREAKING] commits were never checked. ` +
          'Scan by hand with git log against the release this one follows',
      );
    }
    if (bc == null) {
      return FAIL(
        state.breakingScanComplete === false
          ? 'commit range was truncated, so the scan is incomplete and cannot be trusted. ' +
            'Re-run with pagination or scan locally with git log'
          : 'could not enumerate commits to check for [BREAKING] annotations',
      );
    }
    if (bc.length === 0) {
      return PASS(`no [BREAKING] commits since ${state.breakingBaseline}`);
    }
    return FAIL(
      `${state.series} is non-breaking and carries ${bc.length} [BREAKING] commit(s) NOT present in ` +
        `${state.breakingBaseline}: ` +
        bc.map(c => `${c.sha} ${c.title}`).join('; ') +
        `. Each needs a verdict: it is only a real break if the affected API was REACHABLE in ` +
        `${state.breakingBaseline}, per generator target. Revert or record a reviewed exception. ` +
        'See reference/breaking-changes.md',
    );
  },
};

export async function evaluate(names, state, ctx = {}) {
  const results = [];
  for (const name of names) {
    const fn = gates[name];
    if (!fn) {
      throw new Error(`unknown gate: ${name}`);
    }
    results.push({gate: name, ...(await fn(state, ctx))});
  }
  return {
    passed: results.every(r => r.ok),
    results,
  };
}

export function formatGates(evaluated) {
  return evaluated.results
    .map(r => `  ${r.ok ? 'ok  ' : 'FAIL'}  ${r.gate.padEnd(18)} ${r.detail}`)
    .join('\n');
}
