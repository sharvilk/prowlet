// A comment on a line in the shape of GitHub's REST answer (`GET /repos/{o}/{r}/pulls/{n}/comments`), with invented
// names. A reply carries `in_reply_to_id`; an outdated comment has `line` null.

export function lineComment(
  id: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    pull_request_review_id: 900,
    path: 'src/refund.ts',
    line: 42,
    body: '**major: A retried refund pays twice**\n\nWhen the bank call times out.',
    user: { login: 'riley', type: 'User' },
    author_association: 'MEMBER',
    created_at: '2026-12-01T10:00:00Z',
    html_url: `https://github.com/acme/refunds/pull/7#discussion_r${id}`,
    ...extra,
  }
}
