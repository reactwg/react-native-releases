/**
 * Data sources for release state.
 *
 * Everything the deriver reads goes through one of these. `liveSources()` hits
 * the network; `fixtureSources()` replays a recording. Nothing downstream knows
 * which it is talking to, which is what makes the deriver testable and what
 * makes dry-run reproducible.
 */

import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync, existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

import {parseReportMarker} from './release-test.mjs';
import {findBoard, targetReleaseField, targetReleaseNames, itemsWithoutTarget} from './board.mjs';
import {templateResult} from './verify-template.mjs';
import {templateBranch, proposeRow, fetchTemplateDrift} from './branch-cut.mjs';

const exec = promisify(execFile);

const RN_REPO = 'react/react-native';
const RELEASES_REPO = 'reactwg/react-native-releases';
const HERMES_REPO = 'meta/hermes';
const PROJECT_OWNER = 'reactwg';

async function sh(cmd, args, {allowFail = false} = {}) {
  try {
    const {stdout} = await exec(cmd, args, {maxBuffer: 32 * 1024 * 1024});
    return stdout;
  } catch (err) {
    if (allowFail) {
      return '';
    }
    throw new Error(`${cmd} ${args.join(' ')} failed: ${err.message}`);
  }
}

async function gh(args) {
  return sh('gh', args);
}

function parseJSON(raw, fallback) {
  if (!raw || !raw.trim()) {
    return fallback;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * npm's full package document is CDN-cached and served stale for large packages
 * such as react-native. We saw it lag by many minutes during 0.88.0-rc.1, so
 * presence of a specific version is checked against the per-version endpoint,
 * which is authoritative.
 */
/**
 * Every npm read carries a cache-buster. The registry is behind a CDN that
 * caches negatives: polling a version before it publishes caches the 404, and
 * the same URL then keeps answering 404 long after the package is live. That
 * made a successful rc.3 publish look like a failed one for two hours.
 */
async function npmVersionExists(pkg, version) {
  const out = await sh(
    'curl',
    ['-s', '-o', '/dev/null', '-w', '%{http_code}', `https://registry.npmjs.org/${pkg}/${version}?t=${Date.now()}`],
    {allowFail: true},
  );
  return npmVersionStatus(out, `${pkg}@${version}`);
}

/**
 * Only a 404 means "not published". Anything else that is not a 200, including
 * curl's `000` when the registry cannot be reached at all, is an unknown and
 * throws. On 0.88.1 an unreachable registry read as "nothing published", so the
 * copilot proposed a branch cut for 0.88.0-rc.0 on a series that had shipped.
 */
export function npmVersionStatus(httpCode, what) {
  const code = String(httpCode ?? '').trim();
  if (code === '200') {
    return true;
  }
  if (code === '404') {
    return false;
  }
  throw new Error(
    `npm answered ${code || 'nothing'} for ${what}, so whether it is published is unknown. ` +
      'Check that registry.npmjs.org is reachable (doctor checks it) and re-run.',
  );
}

/**
 * The full package document, or a throw. An empty or unparseable answer used to
 * become `{}`, which every caller read as a package with no versions and no
 * dist-tags.
 */
export function parseNpmDocument(raw, pkg) {
  const doc = parseJSON(raw, null);
  if (!doc || typeof doc !== 'object' || typeof doc.versions !== 'object' || doc.versions === null) {
    throw new Error(
      `could not read ${pkg} from the npm registry. Every version would look unpublished, so stopping. ` +
        'Check that registry.npmjs.org is reachable (doctor checks it) and re-run.',
    );
  }
  return doc;
}

async function npmDocument(pkg) {
  const raw = await sh('curl', ['-s', '-f', `https://registry.npmjs.org/${pkg}?t=${Date.now()}`], {allowFail: true});
  return parseNpmDocument(raw, pkg);
}

/**
 * The changelog PR for exactly this version.
 *
 * GitHub search tokenizes `v0.88.0`, so it also matches `v0.88.0-rc.6` and the
 * first hit was the previous RC's closed PR. The bot names its branch
 * `changelog/v<version>`, which is exact.
 */
export function pickChangelogPr(prs, version) {
  return (prs ?? []).find(p => p.headRefName === `changelog/v${version}`) ?? null;
}

/**
 * The React Native commits and PRs a pick request names.
 *
 * Only the "Link to commit or PR to be picked" field names the pick. The
 * Description cites related work, e.g. #1433 links a prerequisite that had
 * already shipped and scraping the whole body matched that and reported the
 * pick as landed when it was still only on main.
 *
 * Only react-native links count. #1569 linked meta/hermes#2113, which was read
 * as react-native #2113 and reported as already on 0.88-stable.
 */
export function pickLinks(body) {
  const field =
    /###\s*Link to commit or PR to be picked\s*\n([\s\S]*?)(?=\n###|$)/i.exec(body ?? '')?.[1] ?? body ?? '';
  const repo = 'github\\.com/(?:react|facebook)/react-native';
  const shas = [...field.matchAll(new RegExp(`${repo}/commit/([0-9a-f]{7,40})`, 'g'))].map(m => m[1]);
  const prs = [...field.matchAll(new RegExp(`${repo}/pull/(\\d+)`, 'g'))].map(m => Number(m[1]));
  return {shas, prs};
}

export function liveSources() {
  return {
    kind: 'live',

    async npmDistTags(pkg) {
      return (await npmDocument(pkg))['dist-tags'] ?? {};
    },

    async npmVersions(pkg) {
      return Object.keys((await npmDocument(pkg)).versions);
    },

    npmVersionExists,

    async npmPublishTimes(pkg) {
      return (await npmDocument(pkg)).time ?? {};
    },

    // No allowFail on the two git reads: a failed ls-remote returned no tags and
    // no branch, which reads as a series that was never released.
    async gitTags() {
      const raw = await sh('git', ['ls-remote', '--tags', `https://github.com/${RN_REPO}.git`]);
      return raw
        .split('\n')
        .map(l => l.split('refs/tags/')[1])
        .filter(Boolean)
        .filter(t => !t.endsWith('^{}'));
    },

    async branchTip(branch) {
      const raw = await sh('git', ['ls-remote', `https://github.com/${RN_REPO}.git`, `refs/heads/${branch}`]);
      const sha = raw.split(/\s+/)[0];
      return sha || null;
    },

    async workflowRuns(branch, limit = 20) {
      const raw = await gh([
        'run',
        'list',
        '--repo',
        RN_REPO,
        '--branch',
        branch,
        '--limit',
        String(limit),
        '--json',
        'databaseId,headSha,workflowName,status,conclusion,createdAt',
      ]);
      return parseJSON(raw, []);
    },

    /**
     * Jobs of a run or null when GitHub will not serve them.
     *
     * Returning null rather than [] matters: [] reads as "the run had no
     * failing jobs", which on a RED run is a false all-clear. GitHub 502s the
     * jobs endpoint for some re-run attempts while still reporting the
     * run-level conclusion correctly, so the caller has to be able to tell
     * "no failures" from "could not look".
     */
    async workflowJobs(runId) {
      try {
        const raw = await gh([
          'run',
          'view',
          String(runId),
          '--repo',
          RN_REPO,
          '--json',
          'jobs',
        ]);
        const jobs = parseJSON(raw, {jobs: []}).jobs ?? [];
        // A failed job's annotations carry the runner's own error, which is
        // what tells an infrastructure loss from a real failure. Job logs are
        // often not served for a job whose runner died.
        for (const j of jobs.filter(x => x.conclusion === 'failure').slice(0, 10)) {
          const ann = await gh(['api', `repos/${RN_REPO}/check-runs/${j.databaseId}/annotations`, '--jq', '[.[] | select(.annotation_level == "failure") | .message] | join("\\n")']).catch(() => '');
          j.failureText = String(ann).trim().slice(0, 2000);
        }
        return jobs;
      } catch {
        return null;
      }
    },

    /**
     * Open pick requests for a series.
     *
     * The series is the TITLE PREFIX, e.g. "[0.88] ...". GitHub's free-text
     * search also matches comment bodies, which pulled a `[0.86]` pick into
     * the 0.88 list and would have had the captain action it. Search to narrow,
     * then filter on the thing that actually defines the series.
     */
    async openPicks(series) {
      const raw = await gh([
        'issue',
        'list',
        '--repo',
        RELEASES_REPO,
        '--state',
        'open',
        '--search',
        series,
        '--limit',
        '50',
        '--json',
        'number,title,labels,comments',
      ]);
      return parseJSON(raw, []).filter(i =>
        new RegExp(`^\\[${series.replace('.', '\\.')}(\\.\\d+)?\\]`).test(i.title ?? ''),
      );
    },

    async projectItems(series) {
      const listRaw = await gh(['project', 'list', '--owner', PROJECT_OWNER, '--limit', '50', '--format', 'json']);
      const projects = parseJSON(listRaw, {projects: []}).projects ?? [];
      const match = projects.find(p => (p.title ?? '').includes(series));
      if (!match) {
        return {project: null, items: []};
      }
      const itemsRaw = await gh([
        'project',
        'item-list',
        String(match.number),
        '--owner',
        PROJECT_OWNER,
        '--limit',
        '200',
        '--format',
        'json',
      ]);
      return {
        project: {number: match.number, title: match.title},
        items: parseJSON(itemsRaw, {items: []}).items ?? [],
      };
    },

    async fileAt(branch, path) {
      const raw = await sh(
        'curl',
        ['-s', `https://raw.githubusercontent.com/${RN_REPO}/${branch}/${path}`],
        {allowFail: true},
      );
      return raw || null;
    },

    async changelogAt(ref) {
      const raw = await sh(
        'curl',
        ['-s', `https://raw.githubusercontent.com/${RN_REPO}/${ref}/CHANGELOG.md`],
        {allowFail: true},
      );
      return raw || null;
    },

    /**
     * Commits sitting on the Hermes stable branch beyond the tag React Native
     * currently pins.
     *
     * Pinning a version that is behind its branch is invisible to a
     * version.properties/package.json consistency check, which is how two
     * unreleased Hermes commits (including a re-landed crash fix) went unnoticed
     * during 0.88.
     */
    async hermesUnreleased(pinnedVersion) {
      const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(pinnedVersion ?? '');
      if (!m) {
        return null;
      }
      const [, line, minor, pinPatch] = m;
      const branch = `${line}.${minor}.0-stable`;
      // Unreleased means not in the LATEST release on this line, not "not in
      // the pin". At the 0.89 cut the branch pinned .0.2 while .0.5 had shipped,
      // so comparing from the pin listed 34 commits where 4 were new.
      const released = Object.keys((await npmDocument('hermes-compiler').catch(() => ({versions: {}}))).versions ?? {})
        .map(v => new RegExp(`^${line}\\.${minor}\\.(\\d+)$`).exec(v))
        .filter(Boolean)
        .map(x => Number(x[1]));
      const latestPatch = released.length ? Math.max(...released) : Number(pinPatch);
      const latestReleased = `${line}.${minor}.${Math.max(latestPatch, Number(pinPatch))}`;
      const tag = `hermes-v${latestReleased}`;
      const raw = await gh([
        'api',
        `repos/${HERMES_REPO}/compare/${tag}...${branch}?per_page=100`,
      ]).catch(() => '');
      const cmp = parseJSON(raw, null);
      if (!cmp) {
        return {branch, tag, resolved: false, commits: []};
      }
      // What the release workflow would actually cut right now. It reads this
      // file verbatim and has no version input, so a stale value re-cuts an
      // already-published version.
      const pkgRaw = await sh(
        'curl',
        ['-s', `https://raw.githubusercontent.com/${HERMES_REPO}/${branch}/npm/hermes-compiler/package.json`],
        {allowFail: true},
      );
      const inTreeVersion = parseJSON(pkgRaw, {}).version ?? null;

      // What decides whether a dispatch publishes anything. After the repo
      // moved to meta/hermes, the workflow's `github.repository ==
      // 'facebook/hermes'` guard skipped every publishing job of a green run,
      // and npm's provenance check needs repository.url to name the repo the
      // workflow runs in.
      const hostRepo = (await gh(['api', `repos/${HERMES_REPO}`, '--jq', '.full_name']).catch(() => '')).trim() || null;
      const workflowRaw = await sh(
        'curl',
        ['-s', '-f', `https://raw.githubusercontent.com/${HERMES_REPO}/${branch}/.github/workflows/rn-build-hermes.yml`],
        {allowFail: true},
      );
      const workflowGuards = [...String(workflowRaw ?? '').matchAll(/github\.repository\s*==\s*'([^']+)'/g)].map(x => x[1]);
      const repositoryUrl = parseJSON(pkgRaw, {}).repository?.url ?? null;

      // Can we cut? The question is whether the in-tree version is ALREADY
      // PUBLISHED, not whether it matches what RN pins. Comparing against the
      // RN pin only looked right by coincidence: after cutting .0.4 the branch
      // still named .0.4, which differs from RN's .0.3, so the gate passed and
      // would have allowed a re-cut of a published version.
      const inTreePublished =
        inTreeVersion != null &&
        (await npmVersionExists('hermes-compiler', inTreeVersion));

      return {
        branch,
        tag,
        resolved: true,
        pinned: pinnedVersion,
        latestReleased,
        pinBehind: latestReleased !== pinnedVersion,
        hostRepo,
        workflowGuards,
        repositoryUrl,
        inTreeVersion,
        inTreePublished,
        wouldRecut: inTreePublished,
        commits: (cmp.commits ?? []).map(c => ({
          sha: c.sha.slice(0, 11),
          subject: c.commit.message.split('\n')[0],
          // The subject alone often does not say whether a commit is a fix.
          body: c.commit.message.split('\n').slice(1).join('\n').trim().slice(0, 2000),
          // The version bump is the tail of the PREVIOUS release, not payload
          // for the next one. It always sits beyond the tag that was just cut,
          // so counting it as unreleased work makes the gate fire after every
          // correctly finished release.
          versionBump: /^Bump hermes-compiler version to /i.test(
            c.commit.message.split('\n')[0],
          ),
          // A double back-out re-lands something previously reverted, which is
          // exactly the case that needs a human rather than an auto-bump.
          reland: /^Back out "Back out/i.test(c.commit.message),
        })),
      };
    },

    /**
     * Resolve each open pick request to the commit it asks for, so a candidate
     * can be assessed BEFORE it lands rather than after.
     */
    async pickCandidates(picks, branch) {
      // A cherry-pick creates a NEW commit object, so the SHA a pick request
      // cites (the main-side one) is never an ancestor of the release branch.
      // `git cherry-pick -x` leaves "(cherry picked from commit <sha>)" in the
      // message, which is the only reliable trail back to the cited SHA.
      let branchMessages = '';
      if (branch) {
        const raw = await gh([
          'api',
          `repos/${RN_REPO}/commits?sha=${branch}&per_page=100`,
          '--jq',
          '[.[].commit.message] | join("\n")',
        ]).catch(() => '');
        branchMessages = raw ?? '';
      }

      const out = [];
      for (const p of picks) {
        const body = await gh([
          'issue',
          'view',
          String(p.number),
          '--repo',
          RELEASES_REPO,
          '--json',
          'body',
          '--jq',
          '.body',
        ]).catch(() => '');

        const {shas, prs} = pickLinks(body);

        let resolved = [];
        for (const sha of shas.slice(0, 4)) {
          // Message AND files: the annotation alone is not enough to judge a
          // candidate. #58063 carried no [BREAKING] tag and was breaking.
          const raw = await gh([
            'api',
            `repos/${RN_REPO}/commits/${sha}`,
            '--jq',
            '{message: .commit.message, files: [.files[] | {f: .filename, a: .additions, d: .deletions}]}',
          ]).catch(() => '');
          const parsed = parseJSON(raw, null);
          if (parsed) {
            resolved.push({
              sha: sha.slice(0, 11),
              message: parsed.message ?? '',
              files: parsed.files ?? [],
            });
          }
        }
        // A pick citing only a PR is still resolvable: Meta's import-and-land
        // closes the PR with mergedAt=null and lands a commit on main whose
        // subject keeps the PR number. Search for that rather than reporting
        // the candidate unassessed, which blocks the release on a pick nobody
        // can evaluate.
        for (const pr of resolved.length ? [] : prs.slice(0, 2)) {
          const raw = await gh([
            'api',
            `search/commits?q=repo:${RN_REPO}+%22(%23${pr})%22`,
            '--jq',
            '[.items[] | {sha: .sha, message: .commit.message}] | .[0:1]',
          ]).catch(() => '');
          const hit = parseJSON(raw, [])[0];
          if (hit) {
            const full = await gh([
              'api',
              `repos/${RN_REPO}/commits/${hit.sha}`,
              '--jq',
              '{message: .commit.message, files: [.files[] | {f: .filename, a: .additions, d: .deletions}]}',
            ]).catch(() => '');
            const parsed = parseJSON(full, null);
            resolved.push({
              sha: hit.sha.slice(0, 11),
              message: parsed?.message ?? hit.message ?? '',
              files: parsed?.files ?? [],
            });
          }
        }

        // A pick can be a backport PR opened straight against the release
        // branch, with no commit on main to cite. Assess the PR's own diff.
        let mergedBackport = false;
        for (const pr of resolved.length || !branch ? [] : prs.slice(0, 2)) {
          const meta = parseJSON(
            await gh([
              'api',
              `repos/${RN_REPO}/pulls/${pr}`,
              '--jq',
              '{base: .base.ref, head: .head.sha, title: .title, body: .body, merged: .merged}',
            ]).catch(() => ''),
            null,
          );
          if (meta?.base !== branch) {
            continue;
          }
          const filesRaw = await gh([
            'api',
            '--paginate',
            `repos/${RN_REPO}/pulls/${pr}/files?per_page=100`,
            '--jq',
            '.[] | {f: .filename, a: .additions, d: .deletions}',
          ]).catch(() => '');
          const prCommits = parseJSON(
            await gh(['api', `repos/${RN_REPO}/pulls/${pr}/commits?per_page=100`, '--jq', '[.[].sha]']).catch(
              () => '',
            ),
            [],
          );
          resolved.push({
            sha: meta.head.slice(0, 11),
            message: `${meta.title}\n\n${meta.body ?? ''}`,
            files: filesRaw
              .split('\n')
              .map(l => parseJSON(l, null))
              .filter(Boolean),
            backportPr: pr,
            prCommits,
          });
          mergedBackport ||= meta.merged === true;
        }

        const prOnly = resolved.length === 0 && prs.length > 0;

        // A pick request stays open until someone closes it, so an open issue
        // can already be on the branch. Re-assessing a landed pick as a
        // candidate is wrong: the decision was made when it was picked and the
        // only thing left is bookkeeping.
        let landed = mergedBackport;

        // A cherry-picked RN commit keeps the PR number in its subject, e.g.
        // "Stop re-creating library package roots on every sync (#58597)", so a
        // pick request that cites only a PR is still checkable.
        for (const pr of prs) {
          if (branchMessages.includes(`(#${pr})`)) {
            landed = true;
            break;
          }
        }

        for (const r of landed ? [] : resolved) {
          // The cherry-pick trailer, which survives the SHA rewrite.
          if (branchMessages.includes(r.sha)) {
            landed = true;
            break;
          }
          // Fall back to ancestry, which covers a pick merged directly rather
          // than cherry-picked.
          if (branch) {
            const raw = await gh([
              'api',
              `repos/${RN_REPO}/compare/${r.sha}...${branch}`,
              '--jq',
              '.status',
            ]).catch(() => '');
            const status = (raw || '').trim().replace(/"/g, '');
            if (status === 'ahead' || status === 'identical') {
              landed = true;
              break;
            }
          }
        }

        const description =
          /###\s*Description\s*\n([\s\S]*?)(?=\n###|$)/i.exec(body)?.[1]?.trim() ?? '';
        out.push({number: p.number, title: p.title, description, resolved, prOnly, landed});
      }

      // Backports are often stacked: each PR carries every commit below it, so
      // its diff is the whole stack. A docs-only pick on top of the SwiftPM
      // stack read as 2655 lines of production code. Assess each pick on the
      // commits it adds and record what it sits on.
      const backports = out.filter(c => c.resolved[0]?.prCommits?.length);
      const stackParent = c => {
        const mine = c.resolved[0].prCommits;
        return backports
          .filter(o => o !== c)
          .filter(o => {
            const theirs = o.resolved[0].prCommits;
            return theirs.length < mine.length && theirs.every(s => mine.includes(s));
          })
          .sort((a, b) => b.resolved[0].prCommits.length - a.resolved[0].prCommits.length)[0];
      };
      const parents = new Map(backports.map(c => [c, stackParent(c)]));
      for (const [c, parent] of parents) {
        if (!parent) {
          continue;
        }
        const r = c.resolved[0];
        const own = r.prCommits.filter(s => !parent.resolved[0].prCommits.includes(s));
        const files = [];
        const messages = [];
        for (const sha of own) {
          const parsed = parseJSON(
            await gh([
              'api',
              `repos/${RN_REPO}/commits/${sha}`,
              '--jq',
              '{message: .commit.message, files: [.files[] | {f: .filename, a: .additions, d: .deletions}]}',
            ]).catch(() => ''),
            null,
          );
          if (parsed) {
            files.push(...(parsed.files ?? []));
            messages.push(parsed.message ?? '');
          }
        }
        r.files = files;
        r.message = `${c.title}\n\n${messages.join('\n\n')}`;
        r.ownCommits = own;
        c.stackedOn = parent.number;
      }
      return out;
    },

    /**
     * Everything the release-crew status message needs to decide done vs
     * in-progress, checked live. Each field is independently falsifiable so the
     * message reports what is true rather than what the captain remembers.
     */
    /**
     * The Test Report issue for a version, with the marker the copilot's test
     * pass writes into its body. The gate reads the marker, not the issue state:
     * a closed issue only says someone closed it.
     */
    /**
     * What the cut's side steps have already done, so a second pass does not
     * offer them again. The nightly counts as done once publish-npm.yml was
     * dispatched on main after the branch's first CI run.
     */
    templateDrift(branch) {
      return fetchTemplateDrift(branch);
    },

    async branchCutFacts(series, branch, {branchExists}) {
      const facts = {template: null, board: null, nightly: null, supportRow: null};
      facts.template = await templateBranch(branch).catch(() => null);
      const board = await findBoard(series).catch(() => null);
      if (board) {
        const {field} = await targetReleaseField(board.number).catch(() => ({field: null}));
        const names = new Set((field?.options ?? []).map(o => o.name));
        facts.board = {...board, missingTargets: targetReleaseNames(series).filter(n => !names.has(n))};
      } else {
        facts.board = {missing: true};
      }
      if (branchExists) {
        const first = parseJSON(await gh(['run', 'list', '--repo', RN_REPO, '--branch', branch, '--limit', '200', '--json', 'createdAt']).catch(() => '[]'), [])
          .map(r => r.createdAt)
          .sort()[0];
        const dispatched = parseJSON(
          await gh(['run', 'list', '--repo', RN_REPO, '--workflow', 'publish-npm.yml', '--branch', 'main', '--event', 'workflow_dispatch', '--limit', '20', '--json', 'createdAt,url,conclusion']).catch(() => '[]'),
          [],
        ).filter(r => first && r.createdAt >= first);
        facts.nightly = {dispatched: dispatched.length > 0, url: dispatched.at(-1)?.url ?? null};
      }
      const row = await proposeRow(series, {ref: branchExists ? branch : 'main'}).catch(() => null);
      facts.supportRow = row ? {present: Boolean(row.existing), row: row.row, notes: row.notes} : null;
      return facts;
    },

    async testReport(version) {
      const raw = await gh([
        'issue', 'list', '--repo', RELEASES_REPO, '--state', 'all',
        '--search', `"[${version}] Test Report" in:title`,
        '--limit', '5', '--json', 'number,title,state,url,body',
      ]).catch(() => '[]');
      const issue = parseJSON(raw, []).find(i => i.title?.trim() === `[${version}] Test Report`);
      return issue ? {number: issue.number, state: issue.state, url: issue.url, marker: parseReportMarker(issue.body)} : null;
    },

    async releaseArtifacts(version, prevVersion) {
      const httpOk = async url => {
        const code = await sh(
          'curl',
          ['-sL', '-o', '/dev/null', '-w', '%{http_code}', url],
          {allowFail: true},
        );
        return code.trim() === '200';
      };

      const maven = `https://repo1.maven.org/maven2/com/facebook/react/react-native-artifacts/${version}`;
      const [mavenDebug, mavenRelease] = await Promise.all([
        httpOk(`${maven}/react-native-artifacts-${version}-reactnative-core-dSYM-debug.tar.gz`),
        httpOk(`${maven}/react-native-artifacts-${version}-reactnative-core-dSYM-release.tar.gz`),
      ]);

      const upgradeHelper = prevVersion
        ? await httpOk(
            `https://raw.githubusercontent.com/react-native-community/rn-diff-purge/diffs/diffs/${prevVersion}..${version}.diff`,
          )
        : false;

      const npmPublished = await npmVersionExists('react-native', version);

      // Does the tag exist? Once it does, the pre-release CI checks are settled:
      // ciGreen gated the publish, so they cannot still be pending. Without this
      // the message reads CI on the branch tip, which the "Release <version>"
      // commit has already moved past and the ticks flip back to pending after
      // a successful release.
      const tagRaw = await sh(
        'git',
        ['ls-remote', '--tags', `https://github.com/${RN_REPO}.git`, `refs/tags/v${version}`],
        {allowFail: true},
      );
      const tagged = Boolean(tagRaw.trim());

      const releaseRaw = await gh([
        'release',
        'view',
        `v${version}`,
        '--repo',
        RN_REPO,
        '--json',
        'tagName,isDraft,isPrerelease,url',
      ]).catch(() => '');
      const release = parseJSON(releaseRaw, null);

      const prRaw = await gh([
        'pr',
        'list',
        '--repo',
        RN_REPO,
        '--search',
        `changelog v${version} in:title`,
        '--state',
        'all',
        '--limit',
        '10',
        '--json',
        'number,state,url,headRefName',
      ]);
      const changelogPr = pickChangelogPr(parseJSON(prRaw, []), version);

      const testReportRaw = await gh([
        'issue',
        'list',
        '--repo',
        RELEASES_REPO,
        '--state',
        'all',
        '--search',
        `"[${version}] Test Report" in:title`,
        '--limit',
        '3',
        '--json',
        'number,state,url',
      ]);
      const testReport = (parseJSON(testReportRaw, [])[0]) ?? null;

      // A .0 has no changelog PR, so its signal is the consolidated heading.
      const mainChangelog = await gh([
        'api',
        `repos/${RN_REPO}/contents/CHANGELOG.md?ref=main`,
        '-H',
        'Accept: application/vnd.github.raw',
      ]).catch(() => '');
      const changelogOnMain = mainChangelog.split('\n').some(l => l.trim() === `## v${version}`);

      // 0.88.0-rc.6 was never published and nothing said so.
      const series = /^(\d+\.\d+)\./.exec(version)?.[1];
      const releasesRaw = await gh(['api', `repos/${RN_REPO}/releases?per_page=50`]).catch(() => '[]');
      const seriesDrafts = parseJSON(releasesRaw, [])
        .filter(r => r.draft)
        .map(r => r.name || r.tag_name)
        .filter(n => series && n?.replace(/^v/, '').startsWith(`${series}.`) && n.replace(/^v/, '') !== version);

      return {
        changelogOnMain,
        seriesDrafts,
        tagged,
        maven: mavenDebug && mavenRelease,
        mavenUrl: maven,
        upgradeHelper,
        npmPublished,
        release,
        changelogPr,
        testReport,
        templateVerified: templateResult(version) != null,
        boardReady: await itemsWithoutTarget(/^(\d+\.\d+)\./.exec(version)?.[1] ?? '')
          .then(missing => (missing == null ? null : missing.length === 0))
          .catch(() => null),
      };
    },

    /**
     * The compare endpoint returns at most 250 commits per page while reporting
     * the true size in `total_commits`. Paginating is mandatory: an unpaginated
     * call against a 554-commit range silently returned 250 and produced a
     * confidently clean breaking-change verdict.
     *
     * Returns {commits, total, complete} so callers can refuse to judge on a
     * partial answer rather than trusting a short list.
     */
    async commitsBetween(base, head) {
      const first = parseJSON(
        await gh(['api', `repos/${RN_REPO}/compare/${base}...${head}?per_page=250`]),
        {},
      );
      const total = first.total_commits ?? 0;
      const commits = [...(first.commits ?? [])];

      for (let page = 2; commits.length < total && page <= 40; page++) {
        const next = parseJSON(
          await gh(['api', `repos/${RN_REPO}/compare/${base}...${head}?per_page=250&page=${page}`]),
          {},
        );
        const batch = next.commits ?? [];
        if (batch.length === 0) {
          break;
        }
        commits.push(...batch);
      }

      return {
        commits: commits.map(c => ({sha: c.sha, message: c.commit.message})),
        total,
        complete: commits.length >= total,
      };
    },
  };
}

/**
 * Replays a recording produced by `record()`. Any source not present in the
 * fixture throws rather than silently falling back to the network, otherwise a
 * test could pass by accidentally reaching the real world.
 */
export function fixtureSources(dir) {
  const load = name => {
    const f = join(dir, `${name}.json`);
    if (!existsSync(f)) {
      throw new Error(`fixture missing: ${f}. Re-record with --record.`);
    }
    return JSON.parse(readFileSync(f, 'utf8'));
  };

  const pick = (name, key) => {
    const data = load(name);
    if (!(key in data)) {
      throw new Error(`fixture ${name}.json has no entry for "${key}"`);
    }
    return data[key];
  };

  return {
    kind: 'fixture',
    async npmDistTags(pkg) {
      return pick('npmDistTags', pkg);
    },
    async npmVersions(pkg) {
      return pick('npmVersions', pkg);
    },
    async npmPublishTimes(pkg) {
      return pick('npmPublishTimes', pkg);
    },
    async npmVersionExists(pkg, version) {
      return (await pick('npmVersions', pkg)).includes(version);
    },
    async gitTags() {
      return load('gitTags');
    },
    async branchTip(branch) {
      return pick('branchTip', branch);
    },
    async workflowRuns(branch) {
      return pick('workflowRuns', branch);
    },
    async workflowJobs(runId) {
      return pick('workflowJobs', String(runId));
    },
    async openPicks(series) {
      return pick('openPicks', series);
    },
    async projectItems(series) {
      return pick('projectItems', series);
    },
    async fileAt(branch, path) {
      return pick('fileAt', `${branch}:${path}`);
    },
    async commitsBetween(base, head) {
      return pick('commitsBetween', `${base}...${head}`);
    },
    async changelogAt(ref) {
      return pick('changelogAt', ref);
    },
    async hermesUnreleased(v) {
      return pick('hermesUnreleased', v);
    },
    async pickCandidates(picks) {
      return pick('pickCandidates', picks.map(p => p.number).join(','));
    },
    async releaseArtifacts(version) {
      return pick('releaseArtifacts', version);
    },
    async testReport(version) {
      try {
        return pick('testReport', version);
      } catch {
        return null;
      }
    },
    async branchCutFacts(series) {
      try {
        return pick('branchCutFacts', series);
      } catch {
        return null;
      }
    },
    // A fixture recorded before this check existed has no answer: unknown, not drift.
    async templateDrift(branch) {
      try {
        return pick('templateDrift', branch);
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Wraps a source set so every call is captured, then written to disk. Used to
 * snapshot a real release moment into a replayable fixture.
 */
export function recordingSources(inner, dir) {
  const captured = {};
  const put = (bucket, key, value) => {
    captured[bucket] = captured[bucket] ?? {};
    if (key == null) {
      captured[bucket] = value;
    } else {
      captured[bucket][key] = value;
    }
    return value;
  };

  return {
    kind: 'recording',
    npmDistTags: async p => put('npmDistTags', p, await inner.npmDistTags(p)),
    npmVersions: async p => put('npmVersions', p, await inner.npmVersions(p)),
    npmPublishTimes: async p => put('npmPublishTimes', p, await inner.npmPublishTimes(p)),
    npmVersionExists: async (p, v) => inner.npmVersionExists(p, v),
    gitTags: async () => put('gitTags', null, await inner.gitTags()),
    branchTip: async b => put('branchTip', b, await inner.branchTip(b)),
    workflowRuns: async b => put('workflowRuns', b, await inner.workflowRuns(b)),
    workflowJobs: async r => put('workflowJobs', String(r), await inner.workflowJobs(r)),
    openPicks: async s => put('openPicks', s, await inner.openPicks(s)),
    projectItems: async s => put('projectItems', s, await inner.projectItems(s)),
    fileAt: async (b, p) => put('fileAt', `${b}:${p}`, await inner.fileAt(b, p)),
    /**
     * Commit bodies are recorded trimmed. The deriver only reads the subject
     * line plus whether the body carries a [BREAKING] tag or a revert marker,
     * so keeping full bodies made the fixture 892KB of text nothing reads.
     */
    commitsBetween: async (b, h) => {
      const full = await inner.commitsBetween(b, h);
      const trimmed = {
        ...full,
        commits: full.commits.map(c => {
          const lines = String(c.message).split('\n');
          const keep = [lines[0]];
          for (const l of lines.slice(1)) {
            if (
              /\[BREAKING\]/i.test(l) ||
              /This reverts commit [0-9a-f]{7,40}/.test(l) ||
              /cherry picked from commit [0-9a-f]{7,40}/.test(l)
            ) {
              keep.push(l);
            }
          }
          return {sha: c.sha, message: keep.join('\n')};
        }),
      };
      return put('commitsBetween', `${b}...${h}`, trimmed);
    },
    changelogAt: async r => put('changelogAt', r, await inner.changelogAt(r)),
    hermesUnreleased: async v => put('hermesUnreleased', v, await inner.hermesUnreleased(v)),
    pickCandidates: async (ps, b) =>
      put('pickCandidates', ps.map(p => p.number).join(','), await inner.pickCandidates(ps, b)),
    releaseArtifacts: async (v, p) =>
      put('releaseArtifacts', v, await inner.releaseArtifacts(v, p)),
    testReport: async v => put('testReport', v, await inner.testReport(v)),
    branchCutFacts: async (series, b, o) => put('branchCutFacts', series, await inner.branchCutFacts(series, b, o)),
    templateDrift: async b => put('templateDrift', b, await inner.templateDrift(b)),
    flush() {
      mkdirSync(dir, {recursive: true});
      for (const [name, data] of Object.entries(captured)) {
        writeFileSync(join(dir, `${name}.json`), JSON.stringify(data, null, 2) + '\n');
      }
      return dir;
    },
  };
}
