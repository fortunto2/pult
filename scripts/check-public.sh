#!/usr/bin/env bash
# Is this tree safe to publish? Greps the files git would commit for
#   1. generic shapes that never belong in a public repo (workers.dev hosts, long numeric Telegram ids, key and token shapes, home paths, real e-mail addresses), and
#   2. your own patterns from a LOCAL file outside the repo: ${PULT_SCRUB_FILE:-~/.config/pult/scrub-patterns.txt}, one extended regex per line, # comments.
# The personal list never enters the repo. A missing file is a warning, not a failure, so a fresh clone and CI still pass on the generic rules; one that is there and cannot be read is exit 2.
# Known-fine matches go in scripts/scrub-allow.txt as `path-regex<TAB>content-regex` lines (each with a reason in a # comment above it).
# The content is the matching line; in a binary file, only the match itself.
#   scripts/check-public.sh            working tree (tracked and new, not ignored)
#   scripts/check-public.sh --staged   the index: exactly what `git commit` would record (the pre-commit hook), scrub-allow.txt included
#   scripts/check-public.sh --history  also every commit message, author line and diff
# Exit 0 clean, 1 a match, 2 could not run or could not read something it had to scan (a refusal too).
set -u
cd "$(git rev-parse --show-toplevel)" || exit 2
SCRUB_FILE="${PULT_SCRUB_FILE:-$HOME/.config/pult/scrub-patterns.txt}"
HISTORY=0 STAGED=0
case "${1:-}" in '') ;; --history) HISTORY=1 ;; --staged) STAGED=1 ;; *) echo "check-public: unknown option $1" >&2; exit 2 ;; esac
TMP="$(mktemp -d)" || exit 2
trap 'rm -rf "$TMP"' EXIT
fail() { echo "check-public: $1; refusing" >&2; exit 2; }

EMAIL='[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'
GENERIC=(
  '[A-Za-z0-9-]+\.workers\.dev'
  '[A-Za-z0-9-]+\.pages\.dev'
  '(^|[^0-9A-Za-z_.:-])[0-9]{8,12}([^0-9A-Za-z_.-]|$)'
  '[0-9]{8,10}:[A-Za-z0-9_-]{35}'
  'sk-[A-Za-z0-9_-]{20,}'
  'gh[pousr]_[A-Za-z0-9]{30,}'
  'github_pat_[A-Za-z0-9_]{30,}'
  'AKIA[0-9A-Z]{16}'
  'xox[abprs]-[A-Za-z0-9-]{10,}'
  'eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.'
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  '/Users/[A-Za-z0-9._-]+/'
  '/home/[A-Za-z0-9._-]+/'
  "$EMAIL"
)
# History lines carry no path to match scrub-allow.txt against, so its fixtures are listed here as content patterns (epoch seconds in tests, all-zero and sequential short ids).
HISTORY_FINE='1[0-9]{9}[,}) ]|0{10}|0123456789|^(\+\+\+|---) '
# One address, never a line: a fine address says nothing about what stands next to it.
ALLOW_EMAIL='(noreply|no-reply)@|@example\.(com|org)$|@users\.noreply\.github\.com$'
# GitHub's private address, <account id>+<login>@users.noreply.github.com, in author lines and Co-authored-by trailers. Only the id is fine, and only there.
GITHUB_ID='(^|[^A-Za-z0-9._%+:-])[0-9]+\+([A-Za-z0-9_-]+(\[bot\])?@users\.noreply\.github\.com)'
# Commits already public whose author address is not a noreply one. History is not rewritten (tags are public);
# each entry is a short hash, and the identity check below keeps the list from growing.
KNOWN_AUTHOR_SLIPS='^(commit )?(21900ef|64eb711) '

SKIP='^scripts/(scrub-allow\.txt|check-public\.sh)$|(^|/)(node_modules|\.venv|_work)/|(^|/)(package-lock\.json|uv\.lock)$|\.(png|jpg|ico|woff2?)$'
# The scanned files live under ROOT, their NUL-delimited names in $TMP/files. For --staged ROOT is a copy of the index (a symlink as its target text),
# so a value that is staged but already gone from the working copy is seen, and an allow line that is not staged does not count.
# The blobs are copied raw: a checkout would run the smudge filters of .gitattributes, and what a filter hides is still in the commit.
ROOT=.
if [ "$STAGED" = 1 ]; then
  ROOT="$TMP/index"
  git ls-files -s -z > "$TMP/entries" || fail "cannot list the index"
  while IFS= read -r -d '' f; do   # <mode> <object id> <stage>TAB<path>
    case "$f" in 160000*) continue ;; esac   # a submodule entry is a commit id, not a file
    oid="${f#* }"; oid="${oid%% *}"; f="${f#*$'\t'}"; to="$ROOT/$f"
    [ -e "$to" ] && fail "two staged files share one name on this disk: $f"
    mkdir -p "${to%/*}" && git cat-file blob "$oid" > "$to" || fail "cannot read the index"
    printf '%s\0' "$f"
  done < "$TMP/entries" > "$TMP/names"
else
  git ls-files -co --exclude-standard -z > "$TMP/entries" || fail "cannot list the files"
  while IFS= read -r -d '' f; do [ -f "$f" ] && printf '%s\0' "$f"; done < "$TMP/entries" > "$TMP/names"   # tracked but deleted here: nothing to read
fi
# What is not plain UTF-8 text (a NUL, a stray byte) goes to $TMP/binary: grep names such a file without its line, or passes over the line without a word.
while IFS= read -r -d '' f; do
  [[ $f =~ $SKIP ]] && continue
  if iconv -f UTF-8 -t UTF-8 "$ROOT/$f" 2>/dev/null | LC_ALL=C tr -d '\0' | cmp -s - "$ROOT/$f"; then printf '%s\0' "$f"; else printf '%s\0' "$f" >&3; fi
done < "$TMP/names" > "$TMP/files" 3> "$TMP/binary"

allowed() {  # $1 path, $2 matching line
  [ -f "$ROOT/scripts/scrub-allow.txt" ] || return 1
  local p c
  while IFS=$'\t' read -r p c; do
    case "$p" in ''|'#'*) continue ;; esac
    if printf '%s' "$1" | grep -qE -- "$p" && printf '%s' "$2" | grep -qE -- "$c"; then return 0; fi
  done < "$ROOT/scripts/scrub-allow.txt"
  return 1
}

other_emails() { grep -aoE -- "$EMAIL" | grep -aviE -- "$ALLOW_EMAIL"; }   # the addresses on stdin that are not known to be fine

bad=0
hits() {  # $1 file list, $2 regex, $3 extra grep flags: path NUL line:text
  # grep's 1 is "no match"; anything above it means a file or the pattern could not be read, and an unread file is not a clean one
  (cd "$ROOT" && xargs -0 bash -c 'grep -a --null -Hn"$1"E -e "$2" -- "${@:3}"; [ $? -le 1 ]' grep "$3" "$2") < "$1"
}
scan() {  # $1 label, $2 regex, $3 extra grep flags
  local path text
  # A binary "line" can be the whole file, so there each match is judged alone (-o). The second pass, by bytes, reads past what is not UTF-8;
  # the first one is what ignores the case of a non-English name.
  { hits "$TMP/files" "$2" "${3:-}" && hits "$TMP/binary" "$2" "o${3:-}" && LC_ALL=C hits "$TMP/binary" "$2" "o${3:-}"; } > "$TMP/hits" || fail "the $1 scan failed"
  while IFS= read -r -d '' path && IFS= read -r text; do
    [ "$2" = "$EMAIL" ] && [ -z "$(printf '%s' "$text" | other_emails)" ] && continue
    allowed "$path" "${text#*:}" && continue
    text="$path:$text"; printf '%s: %s\n' "$1" "${text:0:200}"; bad=1
  done < "$TMP/hits"
}

for re in "${GENERIC[@]}"; do scan generic "$re"; done

# The identity this commit will carry: a real address in the author or committer line is as public as the code.
# Fix: git config user.email <login>@users.noreply.github.com (in every checkout, including a submodule one).
for who in AUTHOR COMMITTER; do
  ident="$(git var "GIT_${who}_IDENT" 2>/dev/null)" || continue
  email="$(printf '%s' "$ident" | sed -n 's/.*<\(.*\)>.*/\1/p')"
  if [ -n "$email" ] && ! printf '%s' "$email" | grep -qiE -- "$ALLOW_EMAIL"; then
    echo "identity: the $(printf '%s' "$who" | tr A-Z a-z) address of this commit is not a noreply one; run: git config user.email <login>@users.noreply.github.com"
    bad=1
  fi
done

# Every message and author line, then every patch: a value that a later commit removed is still public in the earlier one.
if [ "$HISTORY" = 1 ]; then
  { git log --all --format='commit %h %an <%ae>%n%B' &&
    git log --all -p --text --format= -- . ':!*.png' ':!*.jpg' ':!*.ico' ':!*.woff' ':!*.woff2' ':!uv.lock' ':!worker/package-lock.json' ':!scripts/check-public.sh' ':!scripts/scrub-allow.txt'; } > "$TMP/log" || fail "cannot read the history"
  LC_ALL=C tr '\0' '\n' < "$TMP/log" | LC_ALL=C sed 's/^[+ -]//' | LC_ALL=C grep -avE -- "$KNOWN_AUTHOR_SLIPS" > "$TMP/history"
fi
in_history() {  # $1 regex, $2 extra grep flags: the matching history lines
  grep -a"${2:-}"E -e "$1" "$TMP/history" > "$TMP/raw"; [ $? -le 1 ] || fail "the history scan failed"
  LC_ALL=C grep -a"${2:-}"E -e "$1" "$TMP/history" >> "$TMP/raw"; [ $? -le 1 ] || fail "the history scan failed"   # by bytes, as in scan
  LC_ALL=C sort -u "$TMP/raw" > "$TMP/hits"
}

if [ -e "$SCRUB_FILE" ] || [ -L "$SCRUB_FILE" ]; then
  cat -- "$SCRUB_FILE" > "$TMP/patterns" 2>/dev/null || fail "cannot read your personal patterns, $SCRUB_FILE"   # a list that is there and not applied is not a clean scan
  while IFS= read -r re || [ -n "$re" ]; do
    case "$re" in ''|'#'*) continue ;; esac
    scan personal "$re" i
    if [ "$HISTORY" = 1 ]; then
      in_history "$re" ni
      hist="$(head -3 "$TMP/hits" | LC_ALL=C cut -c1-200)"
      [ -n "$hist" ] && { printf 'personal (history): %s\n' "$hist"; bad=1; }
    fi
  done < "$TMP/patterns"
else
  echo "warning: no personal scrub list at $SCRUB_FILE (set PULT_SCRUB_FILE, see examples/scrub-patterns.example.txt); only the generic rules ran" >&2
fi

if [ "$HISTORY" = 1 ]; then
  LC_ALL=C sed -E "s#$GITHUB_ID#\\1\\2#g" "$TMP/history" > "$TMP/no-ids" && mv "$TMP/no-ids" "$TMP/history" || fail "cannot read the history"   # after the personal patterns: one may be such an id
  for re in "${GENERIC[@]}"; do
    in_history "$re"
    if [ "$re" = "$EMAIL" ]; then hist="$({ other_emails < "$TMP/hits"; LC_ALL=C other_emails < "$TMP/hits"; } | LC_ALL=C sort -u | head -3)"
    else hist="$(LC_ALL=C grep -avE "$HISTORY_FINE" "$TMP/hits" | head -3 | LC_ALL=C cut -c1-200)"; fi
    [ -n "$hist" ] && { printf 'generic (history, %s): %s\n' "$re" "$hist"; bad=1; }
  done
fi

[ "$bad" = 0 ] && echo "check-public: clean"
exit "$bad"
