#!/usr/bin/env bash

set -euo pipefail

pr_number=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pr)
      [[ $# -ge 2 ]] || {
        printf 'Missing value for --pr\n' >&2
        exit 2
      }
      pr_number=$2
      shift 2
      ;;
    --help)
      printf 'Usage: %s [--pr NUMBER]\n' "$(basename "$0")"
      exit 0
      ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$pr_number" ]]; then
  pr_number=$(gh pr view --json number --jq '.number')
fi

if [[ ! "$pr_number" =~ ^[1-9][0-9]*$ ]]; then
  printf 'Expected a positive PR number\n' >&2
  exit 2
fi

fetch_pull_request() {
  # The query variables are passed to GitHub, not expanded by Bash.
  # shellcheck disable=SC2016
  gh api graphql \
    -F owner='{owner}' \
    -F repo='{repo}' \
    -F pr="$pr_number" \
    "$@" \
    -f query='
      query($owner: String!, $repo: String!, $pr: Int!, $reviewsCursor: String, $reviewThreadsCursor: String, $commentsCursor: String) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $pr) {
            number
            url
            body
            baseRefOid
            headRefOid
            reviewDecision
            isDraft
            author { login }
            reviews(first: 100, after: $reviewsCursor) {
              pageInfo { hasNextPage endCursor }
              nodes { state body author { login } }
            }
            reviewThreads(first: 100, after: $reviewThreadsCursor) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id
                isResolved
                isOutdated
                path
                line
                comments(first: 100) {
                  pageInfo { hasNextPage endCursor }
                  nodes { body url author { login } }
                }
              }
            }
            comments(first: 100, after: $commentsCursor) {
              pageInfo { hasNextPage endCursor }
              nodes { body url author { login } }
            }
          }
        }
      }
    ' | jq -e '.data.repository.pullRequest // error("Pull request not found")'
}

fetch_thread_comments() {
  # shellcheck disable=SC2016
  gh api graphql -f threadId="$1" -f cursor="$2" -f query='
    query($threadId: ID!, $cursor: String!) {
      node(id: $threadId) {
        ... on PullRequestReviewThread {
          comments(first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes { body url author { login } }
          }
        }
      }
    }
  ' | jq -e '.data.node.comments // error("Review thread not found")'
}

pull_request=$(fetch_pull_request)
if ! jq -e '[.baseRefOid, .headRefOid] | all(type == "string" and test("^([0-9a-f]{40}|[0-9a-f]{64})$"))' <<< "$pull_request" >/dev/null; then
  printf 'GitHub did not return valid PR revisions\n' >&2
  exit 1
fi
for connection in reviews reviewThreads comments; do
  while [[ $(jq -r --arg key "$connection" '.[$key].pageInfo.hasNextPage' <<< "$pull_request") == true ]]; do
    cursor=$(jq -er --arg key "$connection" '.[$key].pageInfo.endCursor' <<< "$pull_request")
    page=$(fetch_pull_request -f "${connection}Cursor=$cursor")
    pull_request=$(printf '%s\n' "$pull_request" "$page" | jq -es --arg key "$connection" '
      if .[0].headRefOid != .[1].headRefOid or .[0].baseRefOid != .[1].baseRefOid then
        error("PR revision changed while fetching feedback. Fetch it again.")
      else
        .[1][$key] as $page | .[0] | .[$key] |= (.nodes += $page.nodes | .pageInfo = $page.pageInfo)
      end
    ')
  done
done

thread_ids=$(jq -r '.reviewThreads.nodes[] | select(.comments.pageInfo.hasNextPage) | .id' <<< "$pull_request")
while IFS= read -r thread_id; do
  [[ -n "$thread_id" ]] || continue
  while [[ $(jq -r --arg id "$thread_id" '.reviewThreads.nodes[] | select(.id == $id) | .comments.pageInfo.hasNextPage' <<< "$pull_request") == true ]]; do
    cursor=$(jq -er --arg id "$thread_id" '.reviewThreads.nodes[] | select(.id == $id) | .comments.pageInfo.endCursor' <<< "$pull_request")
    page=$(fetch_thread_comments "$thread_id" "$cursor")
    pull_request=$(printf '%s\n' "$pull_request" "$page" | jq -es --arg id "$thread_id" '
      .[1] as $page | .[0]
      | (.reviewThreads.nodes[] | select(.id == $id) | .comments) |= (.nodes += $page.nodes | .pageInfo = $page.pageInfo)
    ')
  done
done <<< "$thread_ids"

# A reply is only a receipt, not a resolution. Avoid re-queuing a reported fix
# when its commit is in the PR and the commented path has not changed since.
reported_fixes='{}'
head_sha=$(jq -r '.headRefOid' <<< "$pull_request")
while IFS= read -r candidate; do
  thread_id=$(jq -er '.id' <<< "$candidate")
  source_path=$(jq -er '.path' <<< "$candidate")
  cited_sha=$(jq -er '.sha' <<< "$candidate")
  resolved_sha=$(GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 git rev-parse --verify "${cited_sha}^{commit}" 2>/dev/null) || continue
  GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 git merge-base --is-ancestor "$resolved_sha" "$head_sha" 2>/dev/null || continue
  GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff --quiet --no-ext-diff --no-textconv "$resolved_sha" "$head_sha" -- "$source_path" 2>/dev/null || continue
  reported_fixes=$(jq -c --arg thread "$thread_id" --arg commit "$resolved_sha" '.[$thread] = $commit' <<< "$reported_fixes")
done < <(jq -c '
  .author.login as $author
  | .reviewThreads.nodes[]?
  | select(.isResolved == false and (.path | type == "string" and length > 0) and (.id | type == "string" and length > 0))
  | select((.comments.nodes | length) > 1)
  | .comments.nodes[-1] as $last
  | select($author != null and $last.author.login == $author)
  | ($last.body | capture("^Fixed in `(?<sha>[0-9a-f]{7,64})`\\.")?) as $match
  | {id, path, sha: $match.sha}
' <<< "$pull_request")

jq --argjson reported_fixes "$reported_fixes" '
    def author_login: .author.login // "";
    def review_bot:
      author_login | test("^(warden|cursor|bugbot|seer|copilot|codex|codeql)"; "i");
    def info_bot:
      author_login
      | test("^(codecov|dependabot|renovate|github-actions|mergify|semantic-release|sonarcloud|snyk)|bot$|\\[bot\\]$"; "i");
    def priority:
      (.body // "") as $body
      | if (info_bot and (review_bot | not)) then
          "bot"
        elif ($body | test("^\\s*(?:\\*\\*|__)?(?:h(?:igh)?\\s*:|\\[h\\])"; "i")) then
          "high"
        elif ($body | test("^\\s*(?:\\*\\*|__)?(?:m(?:edium)?\\s*:|\\[m\\])"; "i")) then
          "medium"
        elif ($body | test("^\\s*(?:\\*\\*|__)?(?:l(?:ow)?\\s*:|\\[l\\])"; "i")) then
          "low"
        elif ($body | test("must\\s+(fix|change|update|address)|this\\s+(is\\s+)?(wrong|incorrect|broken|buggy)|security\\s+(issue|vulnerability|concern)|will\\s+(break|cause|fail)|critical|blocker"; "i")) then
          "high"
        elif ($body | test("nit[:\\s]|nitpick|suggestion[:\\s]|consider\\s+|could\\s+(also\\s+)?|might\\s+(want\\s+to|be\\s+better)|optional[:\\s]|minor[:\\s]|style[:\\s]|prefer\\s+|what\\s+do\\s+you\\s+think|up\\s+to\\s+you|take\\s+it\\s+or\\s+leave|fwiw"; "i")) then
          "low"
        else
          "medium"
        end;
    def feedback_item($pr_author):
      (author_login) as $author
      | (.body // "") as $body
      | {
          author: $author,
          body: ($body | gsub("\\n"; " ") | if length > 200 then .[0:200] + "..." else . end),
          full_body: $body
        }
        + if $author == $pr_author then {self_authored: true} else {} end;
    def bucket($items; $name):
      [$items[] | select(.category == $name) | .item];

    . as $pr
    | ($pr.author.login // "") as $pr_author
    | [
        ($pr.reviews.nodes[]?
          | select(.state == "CHANGES_REQUESTED")
          | select((.body // "") != "")
          | select(author_login != $pr_author)
          | {
              category: "high",
              item: (feedback_item($pr_author) + {type: "changes_requested"})
            }),
        ($pr.reviewThreads.nodes[]? as $thread
          | $thread.comments.nodes[0]? as $comment
          | select((($comment.body // "") | length >= 3) or ($thread.comments.nodes | length > 1))
          | ($reported_fixes[$thread.id] // null) as $reported
          | {
              category: (if $thread.isResolved then "resolved" elif $reported then "reported_fixed" else ($comment | priority) end),
              item: (
                ($comment | feedback_item($pr_author))
                + {thread_id: $thread.id, replies: [
                    $thread.comments.nodes[1:][] | {author: author_login, body, url}
                  ]}
                + if $thread.path then {path: $thread.path} else {} end
                + if $thread.line then {line: $thread.line} else {} end
                + if $comment.url then {url: $comment.url} else {} end
                + if $thread.isResolved then {resolved: true} else {} end
                + if $thread.isOutdated then {outdated: true} else {} end
                + if $reported then {reported_fixed_commit: $reported} else {} end
                + if ($comment | review_bot) then {review_bot: true} else {} end
              )
            }),
        ($pr.comments.nodes[]?
          | select((.body // "") | length >= 3)
          | {
              category: priority,
              item: (
                feedback_item($pr_author)
                + if .url then {url: .url} else {} end
                + if review_bot then {review_bot: true} else {} end
              )
            })
      ] as $items
    | (bucket($items; "high")) as $high
    | (bucket($items; "medium")) as $medium
    | (bucket($items; "low")) as $low
    | (bucket($items; "bot")) as $bot
    | (bucket($items; "resolved")) as $resolved
    | (bucket($items; "reported_fixed")) as $reported
    | {
        pr: {
          number: $pr.number,
          url: $pr.url,
          body: $pr.body,
          base_sha: $pr.baseRefOid,
          head_sha: $pr.headRefOid,
          author: $pr_author,
          review_decision: ($pr.reviewDecision // "")
        },
        review_summaries: [
          $pr.reviews.nodes[] | select((.body // "") != "") | {author: author_login, state, body}
        ],
        summary: {
          high: ($high | length),
          medium: ($medium | length),
          low: ($low | length),
          bot_comments: ($bot | length),
          resolved: ($resolved | length),
          reported_fixed: ($reported | length),
          review_bot_feedback: ([$high[], $medium[], $low[], $reported[]] | map(select(.review_bot == true)) | length),
          needs_attention: (($high | length) + ($medium | length))
        },
        feedback: {
          high: $high,
          medium: $medium,
          low: $low,
          bot: $bot,
          resolved: $resolved,
          reported_fixed: $reported
        },
        action_required: (
          if ($high | length) > 0 then "Address high-priority feedback before merge"
          elif ($medium | length) > 0 then "Address medium-priority feedback"
          elif ($low | length) > 0 then "Review low-priority suggestions - ask user which to address"
          else null
          end
        )
      }
  ' <<< "$pull_request"
