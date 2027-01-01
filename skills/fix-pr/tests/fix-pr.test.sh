#!/usr/bin/env bash

set -euo pipefail

skill_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
scripts_dir="$skill_dir/scripts"
tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT

mkdir -p "$tmp_dir/bin"
cat > "$tmp_dir/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail

printf '%q ' "$@" >> "$GH_CALL_LOG"
printf '\n' >> "$GH_CALL_LOG"

if [[ "$1" == "api" && "$2" == "graphql" ]]; then
  call_count=$(cat "$GH_API_CALL_COUNT_FILE")
  call_count=$((call_count + 1))
  printf '%s\n' "$call_count" > "$GH_API_CALL_COUNT_FILE"

  sequenced_response="$GH_API_RESPONSES_DIR/$call_count.json"
  if [[ -f "$sequenced_response" ]]; then
    cat "$sequenced_response"
  else
    cat "$GH_API_RESPONSE"
  fi
  exit 0
fi

if [[ "$1" == "pr" && "$2" == "view" ]]; then
  printf '%s\n' "${GH_PR_NUMBER:-123}"
  exit 0
fi

printf 'Unexpected gh invocation: %s\n' "$*" >&2
exit 1
STUB
chmod +x "$tmp_dir/bin/gh"

export PATH="$tmp_dir/bin:$PATH"
export GH_CALL_LOG="$tmp_dir/gh-calls.log"
export GH_API_RESPONSE="$tmp_dir/api-response.json"
export GH_API_RESPONSES_DIR="$tmp_dir/api-responses"
export GH_API_CALL_COUNT_FILE="$tmp_dir/api-call-count"
mkdir -p "$GH_API_RESPONSES_DIR"
: > "$GH_CALL_LOG"
printf '0\n' > "$GH_API_CALL_COUNT_FILE"

assert_jq() {
  local expression=$1
  local file=$2
  if ! jq -e "$expression" "$file" >/dev/null; then
    printf 'Assertion failed: %s\n' "$expression" >&2
    return 1
  fi
}

cat > "$GH_API_RESPONSE" <<'JSON'
{
  "data": {
    "repository": {
      "pullRequest": {
        "number": 123,
        "url": "https://github.example/pr/123",
        "baseRefOid": "1111111111111111111111111111111111111111",
        "headRefOid": "2222222222222222222222222222222222222222",
        "body": "Description of the proposed change.",
        "reviewDecision": "CHANGES_REQUESTED",
        "isDraft": false,
        "author": {"login": "author"},
        "reviews": {
          "nodes": [
            {
              "state": "CHANGES_REQUESTED",
              "body": "This must be fixed",
              "author": {"login": "reviewer"}
            }
          ]
        },
        "reviewThreads": {
          "nodes": [
            {
              "id": "PRRT_medium",
              "isResolved": false,
              "isOutdated": false,
              "path": "src/example.ts",
              "line": 12,
              "comments": {
                "nodes": [
                  {
                    "id": "PRRC_medium",
                    "body": "m: handle this edge case",
                    "url": "https://github.example/comment/1",
                    "author": {"login": "warden-bot"}
                  },
                  {
                    "id": "PRRC_clarification",
                    "body": "Only the empty case needs to change.",
                    "url": "https://github.example/comment/5",
                    "author": {"login": "reviewer"}
                  }
                ]
              }
            },
            {
              "id": "PRRT_resolved",
              "isResolved": true,
              "isOutdated": false,
              "path": "src/old.ts",
              "line": 4,
              "comments": {
                "nodes": [
                  {
                    "id": "PRRC_resolved",
                    "body": "Already handled",
                    "url": "https://github.example/comment/2",
                    "author": {"login": "reviewer"}
                  }
                ]
              }
            }
          ]
        },
        "comments": {
          "nodes": [
            {
              "body": "**Low: Optional cleanup**",
              "url": "https://github.example/comment/3",
              "author": {"login": "author"}
            },
            {
              "body": "Coverage report",
              "url": "https://github.example/comment/4",
              "author": {"login": "codecov"}
            },
            {
              "body": "**High: Fix the boundary**",
              "author": {"login": "reviewer"}
            }
          ]
        }
      }
    }
  }
}
JSON

fetch_output="$tmp_dir/fetch-output.json"
"$scripts_dir/fetch-pr-feedback.sh" --pr 123 > "$fetch_output"
assert_jq '.summary == {"high":2,"medium":1,"low":1,"bot_comments":1,"resolved":1,"reported_fixed":0,"review_bot_feedback":1,"needs_attention":3}' "$fetch_output"
assert_jq '.pr.base_sha == "1111111111111111111111111111111111111111" and .pr.head_sha == "2222222222222222222222222222222222222222"' "$fetch_output"
assert_jq '.feedback.medium[0] | .thread_id == "PRRT_medium" and .review_bot == true' "$fetch_output"
assert_jq '.feedback.low[0].self_authored == true' "$fetch_output"
grep -q 'api graphql' "$GH_CALL_LOG"
assert_jq '.pr.body == "Description of the proposed change."' "$fetch_output"
assert_jq '.review_summaries == [{author:"reviewer",state:"CHANGES_REQUESTED",body:"This must be fixed"}]' "$fetch_output"
assert_jq '.feedback.medium[0].replies == [{author:"reviewer",body:"Only the empty case needs to change.",url:"https://github.example/comment/5"}]' "$fetch_output"

printf '0\n' > "$GH_API_CALL_COUNT_FILE"
: > "$GH_CALL_LOG"
jq '
  .data.repository.pullRequest.reviewThreads |= (
    .pageInfo = {hasNextPage:true,endCursor:"threads-2"}
    | .nodes[0].comments.pageInfo = {hasNextPage:true,endCursor:"replies-2"}
  )
' "$GH_API_RESPONSE" > "$GH_API_RESPONSES_DIR/1.json"
cat > "$GH_API_RESPONSES_DIR/2.json" <<'JSON'
{
  "data": {"repository":{"pullRequest":{"baseRefOid":"1111111111111111111111111111111111111111","headRefOid":"2222222222222222222222222222222222222222","reviewThreads":{
    "pageInfo":{"hasNextPage":false,"endCursor":null},
    "nodes":[{
      "id":"PRRT_later",
      "isResolved":false,
      "comments":{"nodes":[
        {"body":"?","author":{"login":"second-reviewer"}},
        {"body":"Please cover a separate scenario.","author":{"login":"second-reviewer"}}
      ]}
    }]
  }}}}
}
JSON
cat > "$GH_API_RESPONSES_DIR/3.json" <<'JSON'
{
  "data":{"node":{"comments":{
    "pageInfo":{"hasNextPage":false,"endCursor":null},
    "nodes":[{"body":"The empty case uses the default value.","author":{"login":"author"}}]
  }}}
}
JSON
"$scripts_dir/fetch-pr-feedback.sh" --pr 123 > "$fetch_output"
assert_jq '[.feedback.medium[].thread_id] == ["PRRT_medium","PRRT_later"]' "$fetch_output"
assert_jq '.feedback.medium[1].replies[0].body == "Please cover a separate scenario."' "$fetch_output"
assert_jq '[.feedback.medium[0].replies[].body] == ["Only the empty case needs to change.","The empty case uses the default value."]' "$fetch_output"
grep -q 'reviewThreadsCursor=threads-2' "$GH_CALL_LOG"
grep -q 'threadId=PRRT_medium' "$GH_CALL_LOG"
grep -q 'cursor=replies-2' "$GH_CALL_LOG"

jq '.data.repository.pullRequest.headRefOid = "3333333333333333333333333333333333333333"' "$GH_API_RESPONSES_DIR/2.json" > "$tmp_dir/stale-page.json"
mv "$tmp_dir/stale-page.json" "$GH_API_RESPONSES_DIR/2.json"
printf '0\n' > "$GH_API_CALL_COUNT_FILE"
if "$scripts_dir/fetch-pr-feedback.sh" --pr 123 > "$fetch_output" 2> "$tmp_dir/fetch-error"; then
  printf 'Feedback pages from different revisions unexpectedly succeeded\n' >&2
  exit 1
fi
grep -q 'PR revision changed' "$tmp_dir/fetch-error"

repo="$tmp_dir/driver-repo"
git init --quiet "$repo"
mkdir -p "$repo/src"
printf 'Fixed\n' > "$repo/src/example.ts"
git -C "$repo" add src/example.ts
fixture_commit() {
  git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.test -c core.hooksPath=/dev/null -c commit.gpgSign=false commit --quiet -m fixture
}
fixture_commit
fix_sha=$(git -C "$repo" rev-parse HEAD)
printf 'Later CI change\n' > "$repo/build.txt"
git -C "$repo" add build.txt
fixture_commit
head_sha=$(git -C "$repo" rev-parse HEAD)
reported="$tmp_dir/reported.json"
jq --arg head "$head_sha" --arg commit "$fix_sha" '
  .data.repository.pullRequest.headRefOid = $head
  | .data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes += [{body:("Fixed in `" + $commit[0:7] + "`."),author:{login:"author"}}]
' "$GH_API_RESPONSE" > "$reported"
(cd "$repo" && GH_API_RESPONSE="$reported" GH_API_RESPONSES_DIR="$tmp_dir/no-pages" "$scripts_dir/fetch-pr-feedback.sh" --pr 123) > "$fetch_output"
assert_jq '.summary.reported_fixed == 1 and .summary.needs_attention == 2' "$fetch_output"
assert_jq '.feedback.reported_fixed[0] | .thread_id == "PRRT_medium" and (.reported_fixed_commit | length == 40)' "$fetch_output"

jq '.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes += [{body:"Still reproduces on this revision.",author:{login:"reviewer"}}]' "$reported" > "$tmp_dir/followup.json"
(cd "$repo" && GH_API_RESPONSE="$tmp_dir/followup.json" GH_API_RESPONSES_DIR="$tmp_dir/no-pages" "$scripts_dir/fetch-pr-feedback.sh" --pr 123) > "$fetch_output"
assert_jq '.summary.reported_fixed == 0 and .feedback.medium[0].thread_id == "PRRT_medium"' "$fetch_output"

printf 'Further source change\n' > "$repo/src/example.ts"
git -C "$repo" add src/example.ts
fixture_commit
jq --arg head "$(git -C "$repo" rev-parse HEAD)" '.data.repository.pullRequest.headRefOid = $head' "$reported" > "$tmp_dir/changed.json"
(cd "$repo" && GH_API_RESPONSE="$tmp_dir/changed.json" GH_API_RESPONSES_DIR="$tmp_dir/no-pages" "$scripts_dir/fetch-pr-feedback.sh" --pr 123) > "$fetch_output"
assert_jq '.summary.reported_fixed == 0 and .feedback.medium[0].thread_id == "PRRT_medium"' "$fetch_output"

: > "$GH_CALL_LOG"
if "$scripts_dir/fetch-pr-feedback.sh" --pr @review > "$fetch_output" 2> "$tmp_dir/fetch-error"; then
  printf 'Non-numeric PR input unexpectedly succeeded\n' >&2
  exit 1
fi
grep -q 'Expected a positive PR number' "$tmp_dir/fetch-error"
[[ ! -s "$GH_CALL_LOG" ]]

medium_reply_body="$tmp_dir/medium-reply.md"
high_reply_body="$tmp_dir/high-reply.md"
printf 'Fixed the edge case.\n\nAdded a regression test.\n' > "$medium_reply_body"
printf 'Switched to the supported API.\n' > "$high_reply_body"
printf '0\n' > "$GH_API_CALL_COUNT_FILE"
: > "$GH_CALL_LOG"
cat > "$GH_API_RESPONSES_DIR/1.json" <<'JSON'
{
  "data": {
    "r0": {
      "comment": {
        "id": "PRRC_medium_reply",
        "state": "PENDING",
        "pullRequestReview": {
          "id": "PRR_pending",
          "state": "PENDING"
        }
      }
    },
    "r1": {
      "comment": {
        "id": "PRRC_high_reply",
        "state": "PENDING",
        "pullRequestReview": {
          "id": "PRR_pending",
          "state": "PENDING"
        }
      }
    }
  }
}
JSON
cat > "$GH_API_RESPONSES_DIR/2.json" <<'JSON'
{
  "data": {
    "submitPullRequestReview": {
      "pullRequestReview": {
        "id": "PRR_pending",
        "state": "COMMENTED"
      }
    }
  }
}
JSON
cat > "$GH_API_RESPONSES_DIR/3.json" <<'JSON'
{
  "data": {
    "x0": {
      "thread": {
        "id": "PRRT_medium",
        "isResolved": true
      }
    }
  }
}
JSON

reply_output="$tmp_dir/reply-output.json"
"$scripts_dir/reply-to-feedback.sh" \
  --reply PRRT_medium "$medium_reply_body" \
  --reply PRRT_high "$high_reply_body" \
  --resolve PRRT_medium > "$reply_output"
assert_jq '. == {
  "replied": 2,
  "resolved": 1,
  "operations": [
    {"thread_id":"PRRT_medium","comment_id":"PRRC_medium_reply","review_id":"PRR_pending","review_state":"COMMENTED","status":"ok"},
    {"thread_id":"PRRT_high","comment_id":"PRRC_high_reply","review_id":"PRR_pending","review_state":"COMMENTED","status":"ok"}
  ],
  "resolutions": [
    {"thread_id":"PRRT_medium","is_resolved":true,"status":"ok"}
  ],
  "status": "ok"
}' "$reply_output"
[[ $(grep -c 'api graphql' "$GH_CALL_LOG") -eq 3 ]]
grep -q 'r0: addPullRequestReviewThreadReply' "$GH_CALL_LOG"
grep -q 'r1: addPullRequestReviewThreadReply' "$GH_CALL_LOG"
grep -q 'submitPullRequestReview' "$GH_CALL_LOG"
grep -q 'x0: resolveReviewThread' "$GH_CALL_LOG"
grep -q 'threadId0=PRRT_medium' "$GH_CALL_LOG"
grep -q 'threadId1=PRRT_high' "$GH_CALL_LOG"
grep -q 'resolveThreadId0=PRRT_medium' "$GH_CALL_LOG"
grep -q 'reviewId=PRR_pending' "$GH_CALL_LOG"
grep -q "body0=@$medium_reply_body" "$GH_CALL_LOG"
grep -q "body1=@$high_reply_body" "$GH_CALL_LOG"

printf '0\n' > "$GH_API_CALL_COUNT_FILE"
: > "$GH_CALL_LOG"
cat > "$GH_API_RESPONSES_DIR/1.json" <<'JSON'
{
  "data": {
    "x0": {
      "thread": {
        "id": "PRRT_medium",
        "isResolved": true
      }
    }
  }
}
JSON

resolve_output="$tmp_dir/resolve-output.json"
"$scripts_dir/reply-to-feedback.sh" --resolve PRRT_medium > "$resolve_output"
assert_jq '. == {
  "replied": 0,
  "resolved": 1,
  "operations": [],
  "resolutions": [
    {"thread_id":"PRRT_medium","is_resolved":true,"status":"ok"}
  ],
  "status": "ok"
}' "$resolve_output"
[[ $(grep -c 'api graphql' "$GH_CALL_LOG") -eq 1 ]]
grep -q 'x0: resolveReviewThread' "$GH_CALL_LOG"
if grep -q 'addPullRequestReviewThreadReply' "$GH_CALL_LOG"; then
  printf 'Resolve-only operation unexpectedly created a reply\n' >&2
  exit 1
fi

printf 'fix-pr shell tests passed\n'
