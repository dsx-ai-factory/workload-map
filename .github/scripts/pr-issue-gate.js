// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Decision logic of the PR issue gate workflow
// (.github/workflows/pr-issue-gate.yaml). actions/github-script calls the
// exported function with its github, context, and core objects.
module.exports = async ({ github, context, core }) => {
  const { owner, repo } = context.repo;
  const number = context.payload.pull_request.number;
  const enforce = process.env.PR_GATE_ENFORCE === 'true';
  const marker = '<!-- karta:pr-issue-gate -->';
  const botLogin = 'github-actions[bot]';
  const sameLogin = (a, b) => (a || '').toLowerCase() === (b || '').toLowerCase();

  // The legacy permission field reports maintain as write and triage
  // as read, so admin and write cover every role with write access.
  const hasWriteAccess = async (login) => {
    try {
      const { data } = await github.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: login });
      return data.permission === 'admin' || data.permission === 'write';
    } catch (err) {
      if (err.status === 404) return false;
      throw err;
    }
  };

  // Read the pull request again: the event payload can be older than
  // the current body and state.
  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: number });
  const author = pr.user.login;
  if (pr.state !== 'open') {
    core.info(`#${number} is ${pr.state}. Nothing to check.`);
    return;
  }
  if (pr.user.type === 'Bot') {
    core.info(`@${author} is a bot. The check does not apply.`);
    return;
  }
  if (await hasWriteAccess(author)) {
    core.info(`@${author} has write access. The check does not apply.`);
    return;
  }

  const events = await github.paginate(github.rest.issues.listEvents, { owner, repo, issue_number: number, per_page: 100 });
  for (const event of events) {
    if (event.event === 'reopened' && event.actor && await hasWriteAccess(event.actor.login)) {
      core.info(`@${event.actor.login} reopened #${number} with write access. The check does not apply.`);
      return;
    }
  }

  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const repoRef = `${escape(owner)}/${escape(repo)}`;
  const keyword = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+`;
  const target = String.raw`(?:#|${repoRef}#|https://github\.com/${repoRef}/issues/)(\d+)\b`;
  const pattern = new RegExp(keyword + target, 'gi');
  const body = (pr.body || '').replace(/<!--[\s\S]*?-->/g, '');
  const numbers = [...new Set([...body.matchAll(pattern)].map((m) => Number(m[1])))];

  const problems = [];
  if (numbers.length === 0) {
    problems.push('The description has no closing keyword with an issue of this repository, such as `Fixes #123`.');
  }
  const issuePrefix = `https://github.com/${owner}/${repo}/issues/`.toLowerCase();
  for (const n of numbers) {
    let issue;
    try {
      ({ data: issue } = await github.rest.issues.get({ owner, repo, issue_number: n }));
    } catch (err) {
      if (err.status !== 404 && err.status !== 410) throw err;
      problems.push(`#${n} does not exist in this repository.`);
      continue;
    }
    if (issue.pull_request) {
      problems.push(`#${n} is a pull request, not an issue.`);
    } else if (!issue.html_url.toLowerCase().startsWith(issuePrefix)) {
      problems.push(`#${n} moved to another repository.`);
    } else if (issue.state !== 'open') {
      problems.push(`#${n} is closed.`);
    } else if (!issue.assignees.some((a) => sameLogin(a.login, author))) {
      problems.push(`#${n} is not assigned to @${author}.`);
    } else {
      core.info(`#${n} is open and assigned to @${author}. The check passes.`);
      return;
    }
  }

  const contributing = `https://github.com/${owner}/${repo}/blob/${pr.base.repo.default_branch}/CONTRIBUTING.md#before-you-start`;
  const comment = [
    `@${author}, this pull request is closed because it does not reference an issue that is assigned to you.`,
    '',
    'A pull request from an author without write access must name an open issue of this repository with a closing keyword. The issue must be assigned to the author of the pull request.',
    '',
    ...problems.map((p) => `- ${p}`),
    '',
    'To continue:',
    '',
    '1. Find an open issue for this change, or open a new issue.',
    '2. Comment on the issue and ask a maintainer to assign it to you.',
    '3. After the assignment, put `Fixes #<issue number>` in the pull request description.',
    '4. Open a new pull request, or ask a maintainer to reopen this one.',
    '',
    `The full rules are in [CONTRIBUTING.md](${contributing}).`,
    '',
    marker,
  ].join('\n');

  await core.summary
    .addHeading(`#${number} fails the issue gate`, 3)
    .addList(problems)
    .addRaw(enforce ? 'The job comments and closes the pull request.' : 'PR_GATE_ENFORCE is not "true". The job changes nothing.')
    .write();
  if (!enforce) {
    core.notice(`Dry run: #${number} would be closed. ${problems.join(' ')}`);
    return;
  }

  // The marker check stops a re-run from posting the same comment
  // twice. Only a comment by the bot counts, so a quoted marker does
  // not.
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: number, per_page: 100 });
  if (!comments.some((c) => c.user && c.user.login === botLogin && (c.body || '').includes(marker))) {
    await github.rest.issues.createComment({ owner, repo, issue_number: number, body: comment });
  }
  await github.rest.pulls.update({ owner, repo, pull_number: number, state: 'closed' });
  core.info(`Closed #${number}.`);
};
