import { readFileSync } from "node:fs";

// GitHub accepts LEFT for deletions and RIGHT for additions or context.
function canAnchor(patch, line, side) {
	let left = 0;
	let right = 0;
	let inHunk = false;
	for (const row of patch.split("\n")) {
		if (row.startsWith("@@")) {
			const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
			inHunk = Boolean(hunk);
			if (hunk) {
				left = Number(hunk[1]);
				right = Number(hunk[2]);
			}
			continue;
		}
		if (!inHunk) continue;
		switch (row[0]) {
			case "-":
				if (side === "LEFT" && left === line) return true;
				left++;
				break;
			case " ":
				left++;
				// Context lines are anchored on the right, like additions.
				if (side === "RIGHT" && right === line) return true;
				right++;
				break;
			case "+":
				if (side === "RIGHT" && right === line) return true;
				right++;
				break;
		}
	}
	return false;
}

const [reviewPath, filesPath] = process.argv.slice(2);
if (!reviewPath || !filesPath)
	throw new Error("Usage: node prepare-review.mjs REVIEW_JSON FILE_PAGES_JSON");
const review = JSON.parse(readFileSync(reviewPath, "utf8"));
if (
	review.status !== "completed" ||
	!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(review.headSha) ||
	!Array.isArray(review.findings)
) {
	throw new Error("Expected a completed revision-pinned review.");
}
const pages = JSON.parse(readFileSync(filesPath, "utf8"));
if (!Array.isArray(pages) || !pages.every(Array.isArray))
	throw new Error("Expected GitHub PR file pages from gh api --paginate --slurp.");
const files = pages.flat();
const followUp = review.followUp ?? [];
const alreadyPublished = new Set(
	followUp.filter((item) => item.status === "still-open").map((item) => item.findingIndex),
);
const comments = [];
const fallback = [];
for (const [index, finding] of review.findings.entries()) {
	if (alreadyPublished.has(index)) continue;
	const side = finding.side === "base" ? "LEFT" : "RIGHT";
	const file = files.find((item) =>
		(side === "LEFT" ? item.previous_filename ?? item.filename : item.filename) === finding.path,
	);
	const body = [
		`**${finding.severity}:** ${finding.problem}`,
		finding.evidence,
		finding.proposal && `**Proposed change:** ${finding.proposal}`,
	].filter(Boolean).join("\n\n");
	if (file?.patch && canAnchor(file.patch, finding.line, side)) {
		comments.push({ path: file.filename, line: finding.line, side, body });
	} else {
		fallback.push(`\`${finding.path}:${finding.line}\` (${side === "LEFT" ? "base" : "head"})\n\n${body}`);
	}
}
const newCount = comments.length + fallback.length;
const body = [
	`Reviewed \`${review.headSha}\`. ${newCount ? `${newCount} new finding${newCount === 1 ? "" : "s"}.` : "No new findings."}`,
	...followUp.map((item) => `- **${item.status === "addressed" ? "Addressed" : "Still open"}** (${item.id}): ${item.evidence}`),
	...fallback,
].join("\n\n");
process.stdout.write(`${JSON.stringify({ commit_id: review.headSha, event: "COMMENT", body, comments }, null, 2)}\n`);
