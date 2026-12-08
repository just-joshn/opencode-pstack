#!/usr/bin/env bash
# Read-only worktree prune audit. Classifies every git worktree by size, merge
# state, uncommitted work, remote/PR state, and the most recent chat that
# operated in it. Emits a table sorted by size with a suggested bucket. Never
# deletes anything; deletion stays a human-gated step in the playbook.
#
# Usage: worktree-audit.sh [-b|--base <ref>] [repo-path]
#   repo-path defaults to the current repo.
#   -b sets the ref the MERGED column checks against (e.g. origin/integration).
#   Without it the base is origin/HEAD, then origin/main, then origin/master.
#   origin/HEAD is the remote's default branch, not necessarily the branch PRs
#   merge into; pass -b when they differ.
set -u

base=""
while [ $# -gt 0 ]; do
	case "$1" in
	-b | --base)
		[ $# -ge 2 ] || {
			echo "error: $1 needs a ref" >&2; exit 2
		}
		base="$2"; shift 2
		;;
	-h | --help)
		sed -n '2,/^set -u/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0
		;;
	-*)
		echo "error: unknown option: $1" >&2; exit 2
		;;
	*) break ;;
	esac
done

repo="${1:-$(git rev-parse --show-toplevel 2>/dev/null)}"
[ -z "$repo" ] && {
	echo "not in a git repo; pass a repo path" >&2; exit 1
}
cd "$repo" || exit 1
git rev-parse --git-dir >/dev/null 2>&1 || {
	echo "error: not a git repo: $repo" >&2; exit 1
}

main_wt=$(git worktree list --porcelain | sed -n '/^worktree /{s/^worktree //p;q;}')

if [ -z "$base" ]; then
	for cand in "$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null)" origin/main origin/master; do
		[ -n "$cand" ] && git rev-parse --verify --quiet "$cand^{commit}" >/dev/null && {
			base="$cand"; break
		}
	done
	[ -z "$base" ] && {
		echo "error: no base ref (origin/HEAD, origin/main, origin/master all missing); pass -b <ref>" >&2; exit 1
	}
	echo "warn: no -b given; MERGED checks against $base" >&2
fi

# The base drives the merge check. The fetch is best-effort (stale is fine for
# a first pass) and runs before the check, since -b may name a branch not
# fetched yet. The explicit refspec creates it even in a single-branch clone.
case "$base" in
origin/*) git fetch origin "+refs/heads/${base#origin/}:refs/remotes/$base" --quiet 2>/dev/null ||
	echo "warn: could not fetch $base; merged column may be stale" >&2 ;;
esac
git rev-parse --verify --quiet "$base^{commit}" >/dev/null 2>&1 || {
	echo "error: base ref not found: $base" >&2; exit 1
}

# A bare repository lists itself first, so its trunk is the worktree on the base branch.
base_ref=$(git rev-parse --symbolic-full-name "$base" 2>/dev/null)
case "$base_ref" in
refs/remotes/*) base_branch="${base_ref#refs/remotes/*/}" ;;
refs/heads/*) base_branch="${base_ref#refs/heads/}" ;;
*) base_branch="" ;;
esac
trunk_wt=$(git worktree list --porcelain | awk -v branch="branch refs/heads/$base_branch" '
	/^worktree / { wt = substr($0, 10) }
	$0 == branch { print wt; exit }')

# GNU coreutils (Linux, Homebrew gnubin) reads `stat -f` as file system status
# and `date -r` as a file, so pick the stat and date flags once.
if stat -c %Y / >/dev/null 2>&1; then
	stat_fmt=(-c '%Y %n')
	fmt_day() { date -d "@$1" '+%Y-%m-%d'; }
else
	stat_fmt=(-f '%m %N')
	fmt_day() { date -r "$1" '+%Y-%m-%d'; }
fi

prs=$(mktemp)
pr_known=no
have_jq=yes
command -v jq >/dev/null 2>&1 || have_jq=no
if [ "$have_jq" = no ]; then
	echo "warn: jq not found; PR and OpenCode session data unavailable, PR column is ? and nothing is bucketed safe" >&2
elif command -v origin >/dev/null 2>&1 &&
	raw=$(origin pr list --author "@me" --state all --limit 1000 \
		--json number,status,headRef 2>/dev/null) &&
	printf '%s' "$raw" | jq '[.[] | {number, state: (.status // "" | ascii_downcase), head: .headRef, oid: null}]' >"$prs" 2>/dev/null; then
	pr_known=yes
elif ! command -v gh >/dev/null 2>&1; then
	echo "warn: gh not found; PR data unavailable, PR column is ? and nothing is bucketed safe" >&2
elif raw=$(gh pr list --author "@me" --state all --limit 1000 \
	--json number,state,headRefName,headRefOid 2>/dev/null) &&
	printf '%s' "$raw" | jq '[.[] | {number, state: (.state // "" | ascii_downcase), head: .headRefName, oid: .headRefOid}]' >"$prs" 2>/dev/null; then
	pr_known=yes
else
	echo "warn: gh pr list failed (not authenticated? run gh auth login); PR data unavailable, PR column is ? and nothing is bucketed safe" >&2
fi
[ "$pr_known" = yes ] || echo "[]" >"$prs"

# Transcripts dir: ~/.cursor/projects/<slugified-repo-path>/agent-transcripts.
slug=$(printf '%s' "$main_wt" | sed 's#^/##; s#/#-#g')
transcripts="$HOME/.cursor/projects/$slug/agent-transcripts"
now=$(date +%s)

# OpenCode sessions of every worktree of this repo, delegated child sessions
# included, fetched once as [{directory, updated}] with updated in epoch ms.
# `opencode session list` omits child sessions, so page through the API.
sessions=$(mktemp)
echo "[]" >"$sessions"
sessions_known=no
if [ "$have_jq" = yes ] && command -v opencode >/dev/null 2>&1; then
	route="/api/session?limit=1000"
	while :; do
		if ! page=$(cd "$main_wt" && opencode api get "$route" 2>/dev/null) ||
			! next=$(printf '%s' "$page" | jq -er '
				select((.data | type) == "array" and
					all(.data[]; (.location.directory | type) == "string" and (.time.updated | type) == "number")) |
				if (.data | length) == 0 then "" else (.cursor.next // "" | strings) end' 2>/dev/null) ||
			! printf '%s' "$page" | jq -s '.[0] + [.[1].data[] | {directory: .location.directory, updated: .time.updated}]' \
				"$sessions" - >"$sessions.page" 2>/dev/null; then
			break
		fi
		mv "$sessions.page" "$sessions" || break
		[ -n "$next" ] || {
			sessions_known=yes; break
		}
		[ "$route" != "/api/session?cursor=$next" ] || break
		route="/api/session?cursor=$next"
	done
	rm -f "$sessions.page"
	[ "$sessions_known" = yes ] ||
		echo "warn: opencode api get /api/session failed; OpenCode session data incomplete, LAST_CHAT may be ? and nothing is bucketed safe" >&2
elif [ "$have_jq" = yes ]; then
	echo "warn: opencode not found; OpenCode session data unavailable, LAST_CHAT may be ? and nothing is bucketed safe" >&2
fi

echo "# base: $base"
printf "SIZE\tAGE\tMERGED\tDIRTY\tREMOTE\tPR\tLAST_CHAT\tBUCKET\tWORKTREE\n"

git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
	[ "$wt" = "$main_wt" ] || [ "$wt" = "$trunk_wt" ] && continue

	# Git activity: the admin dir's mtime moves on commit, checkout and index refresh.
	git_ts=$(stat "${stat_fmt[@]}" "$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null)" 2>/dev/null | awk '{print $1}')

	size=$(du -sh "$wt" 2>/dev/null | awk '{print $1}')
	head=$(git -C "$wt" rev-parse HEAD 2>/dev/null)
	head_ts=$(git -C "$wt" log -1 --format='%ct' HEAD 2>/dev/null || echo 0)
	age=$([ "$head_ts" -gt 0 ] 2>/dev/null && echo "$(((now - head_ts) / 86400))d" || echo "?")

	git merge-base --is-ancestor "$head" "$base" 2>/dev/null && head_in_base=YES || head_in_base=no

	# Distinguish real WIP (tracked edits) from disposable untracked scratch.
	porcelain=$(git -C "$wt" --no-optional-locks status --porcelain 2>/dev/null)
	if [ -z "$porcelain" ]; then
		dirty=clean
	elif printf '%s\n' "$porcelain" | grep -qv '^??'; then
		dirty="wip:$(printf '%s\n' "$porcelain" | grep -cv '^??')"
	else dirty="scratch:$(printf '%s\n' "$porcelain" | grep -c '^??')"; fi

	branch=$(git -C "$wt" symbolic-ref --quiet --short HEAD 2>/dev/null || echo "")
	if [ -z "$branch" ]; then
		remote=detached
	elif git -C "$wt" show-ref --verify --quiet "refs/remotes/origin/$branch"; then
		[ "$(git -C "$wt" rev-parse "origin/$branch" 2>/dev/null)" = "$head" ] &&
			remote=pushed ||
			remote="ahead$(git -C "$wt" rev-list --count "origin/$branch..HEAD" 2>/dev/null)"
	else remote=no-remote; fi

	pr_merged=no
	if [ "$pr_known" = yes ]; then
		pr=$([ -n "$branch" ] && jq -r --arg b "$branch" --arg h "$head" \
			'[.[] | select(.head==$b)][0] // empty |
			"#\(.number)/\(.state)" + (if .state != "merged" then ""
				elif .oid == null then ":head-unknown"
				elif .oid == $h then "" else ":head-moved" end)' "$prs" 2>/dev/null)
		[ -z "$pr" ] && pr="-"
		case "$pr" in */merged) pr_merged=yes ;; esac
	else pr="?"; fi

	# Most recent chat whose transcript operated in this worktree. Match path
	# followed by "/" or a quote so glint-482 does not match glint-482-r37.
	last="-"
	last_ts=0
	if [ -d "$transcripts" ]; then
		f=$(rg -l0 -e "${wt}/" -e "${wt}\"" "$transcripts" 2>/dev/null |
			xargs -0 stat "${stat_fmt[@]}" 2>/dev/null | sort -rn | head -1)
		[ -n "$f" ] && last_ts=$(echo "$f" | awk '{print $1}')
	fi
	oc_ts=$(jq -r --arg wt "$wt" '[.[] | select(.directory == $wt or (.directory | startswith($wt + "/"))) | .updated / 1000 | floor] | max // 0' "$sessions" 2>/dev/null)
	[ "${oc_ts:-0}" -gt "$last_ts" ] 2>/dev/null && last_ts=$oc_ts
	if [ "$last_ts" -gt 0 ]; then
		last=$(fmt_day "$last_ts" 2>/dev/null)
	elif [ "$sessions_known" = no ]; then last="?"; fi
	recent=no
	for ts in "$last_ts" "${git_ts:-0}"; do
		[ "$ts" -gt 0 ] 2>/dev/null && [ $(((now - ts) / 86400)) -le 4 ] && recent=yes
	done

	case "$dirty" in wip:*) bucket=hold-wip ;; *)
		case "$pr" in */open | */draft) bucket=hold-open-pr ;; *)
			if [ "$recent" = yes ]; then
				bucket=verify-recent-chat
			elif [ "$pr_known" = yes ] && [ "$sessions_known" = yes ] && { [ "$head_in_base" = YES ] || [ "$pr_merged" = yes ]; }; then
				bucket=safe
			else bucket=review; fi
			;;
		esac
		;;
	esac

	printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n" \
		"$size" "$age" "$head_in_base" "$dirty" "$remote" "$pr" "$last" "$bucket" "$wt"
done | sort -t$'\t' -k1,1 -rh

rm -f "$prs" "$sessions"
