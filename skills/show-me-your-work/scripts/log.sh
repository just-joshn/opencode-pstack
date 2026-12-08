#!/usr/bin/env bash
# Append a well-formed row to a show-me-your-work decision log (TSV).
# Usage: log.sh <logfile> <phase> <decision> <why> <evidence> <result>
set -euo pipefail

usage='usage: log.sh <logfile> <phase> <decision> <why> <evidence> <result>'
case "${1-}" in
-h | --help)
	printf '%s\n' "$usage"
	exit 0
	;;
esac
if [ "$#" -ne 6 ]; then
	printf '%s\n' "$usage" >&2
	exit 1
fi

logfile="$1"
shift

logdir="$(dirname "$logfile")"
if [ -n "$logdir" ] && [ "$logdir" != "." ] && [ ! -d "$logdir" ]; then
	mkdir -p "$logdir"
fi

# Use `>>` here, never `>`. A network mount can fail this test for a log
# that exists. Then the cost is one stray header line, not the rows.
if [ ! -s "$logfile" ]; then
	printf 'ts\tphase\tdecision\twhy\tevidence\tresult\n' >>"$logfile"
fi

ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# Replace tabs/newlines/CR with spaces so cells stay on one line, and
# prefix any cell whose first non-space char a spreadsheet would parse as
# a formula (=, +, -, @) with a single quote. The skill expects this log
# to be read in spreadsheets, so attacker-controlled evidence (PR titles,
# filenames, generated text) must not become formula execution when a
# reviewer opens the file.
clean() {
	local v
	v=$(printf '%s' "$1" | tr '\t\n\r' '   ')
	case "${v#"${v%%[![:space:]]*}"}" in
	=* | +* | -* | @*) printf "'%s" "$v" ;;
	*) printf '%s' "$v" ;;
	esac
}
printf '%s\t%s\t%s\t%s\t%s\t%s\n' \
	"$ts" "$(clean "$1")" "$(clean "$2")" "$(clean "$3")" "$(clean "$4")" "$(clean "$5")" \
	>>"$logfile"
