#!/usr/bin/env bash
# driveget.yazi — fast TestingLogs downloads with `rclone copy` against the
# Drive remote instead of the FUSE mount (one stream per file through the mount
# is throttled to ~0.4 MB/s; chunked multi-thread copies reach 5–10 MB/s).
#
#   driveget.sh sel  <mount-path>...    entries marked in yazi under the mount
#   driveget.sh pick [yazi-cwd]         fzf multi-picker over the remote listing
#   driveget.sh log                     page the latest transfer log
#   driveget.sh refresh [cwd]           flush the rclone mount holding cwd (SIGHUP)
#   driveget.sh --list <scope> [--refresh]       (fzf reload helper)
#   driveget.sh --worker <dest> <jobfile> <log>  (detached transfer)
#
# Layout under the chosen destination (nothing already there is moved):
#   picked file    -> <dest>/<file>             (flat, no Drive parent folders)
#   picked folder  -> <dest>/<folder>/...       (the folder itself + its subtree)
#
# Overridable via env: DRIVEGET_REMOTE, DRIVEGET_MOUNT, DRIVEGET_DEFAULT_DEST,
# DRIVEGET_STREAMS (lower to ~8 on 403/rateLimitExceeded), DRIVEGET_CACHE_TTL.

set -uo pipefail

REMOTE=${DRIVEGET_REMOTE:-"gdrive,root_folder_id=1U61kI1cgaVPuLPpTWTIZ2cLJiVdk2Vq1:"}
MOUNT=${DRIVEGET_MOUNT:-"$HOME/GDrive/TestingLogs"}
DEFAULT_DEST=${DRIVEGET_DEFAULT_DEST:-/mnt/Logs}
STREAMS=${DRIVEGET_STREAMS:-12}
CACHE_TTL=${DRIVEGET_CACHE_TTL:-900} # seconds a cached listing stays fresh
STATE=${XDG_CACHE_HOME:-$HOME/.cache}/driveget
RFAST=(--transfers 4 --multi-thread-streams "$STREAMS" --multi-thread-cutoff 64M)

SELF=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/$(basename -- "${BASH_SOURCE[0]}")
mkdir -p "$STATE/listings" "$STATE/logs"

C_DIM=$'\033[2m' C_BOLD=$'\033[1m' C_RED=$'\033[31m' C_CYAN=$'\033[36m' C_RST=$'\033[0m'

# Report back to the yazi instance that spawned us; desktop notification if
# that yazi is gone (the worker may outlive it).
notify() { # <level> <content>
	local msg=${2//[\\\"]/\'}
	if [[ -n ${YAZI_ID:-} ]] && ya emit-to "$YAZI_ID" plugin driveget "notify $1 \"$msg\"" >/dev/null 2>&1; then
		return 0
	fi
	command -v notify-send >/dev/null && notify-send -a driveget "Drive" "$2" 2>/dev/null
	return 0
}

die() { printf '%s%s%s\n' "$C_RED" "$*" "$C_RST" >&2; [[ -n ${YAZI_ID:-} ]] && notify error "$*"; exit 1; }

human() { # bytes -> 1.2G
	awk -v s="$1" 'BEGIN { split("B K M G T", u, " "); i = 1
		while (s >= 1024 && i < 5) { s /= 1024; i++ }
		printf (i == 1 ? "%d%s" : "%.1f%s"), s, u[i] }'
}

# Mount path -> path relative to the remote root ("" for the root itself).
to_rel() {
	local p=$1 m=$MOUNT
	p=$(realpath -s -- "$p") m=$(realpath -s -- "$m")
	[[ $p == "$m" ]] && { printf ''; return 0; }
	[[ $p == "$m"/* ]] || return 1
	printf '%s' "${p#"$m"/}"
}

# ── listing (cached per scope) ───────────────────────────────────────────────
# Output lines: "<rel-path>\t<display>", dirs end with "/". rel-path is relative
# to the remote root so it can be fed straight to rclone.
list_scope() { # <scope> [--refresh]
	local scope=$1 refresh=${2:-} key cache
	key=$(printf '%s' "${scope:-/}" | md5sum | cut -c1-16)
	cache=$STATE/listings/$key.tsv
	if [[ $refresh == --refresh || ! -s $cache ]] ||
		(($(date +%s) - $(stat -c %Y "$cache") > CACHE_TTL)); then
		printf '%slisting %s on Drive…%s\n' "$C_DIM" "${scope:-TestingLogs root}" "$C_RST" >&2
		rclone lsf -R --fast-list --format tsp --separator $'\t' \
			"$REMOTE${scope:+$scope}" >"$cache.tmp" 2>"$STATE/listings/last-error" ||
			{ rm -f "$cache.tmp"; die "rclone lsf failed: $(tail -1 "$STATE/listings/last-error")"; }
		mv "$cache.tmp" "$cache"
	fi
	# t=time  s=size(-1 for dirs)  p=path relative to scope
	sort -t$'\t' -k3,3 "$cache" | awk -F'\t' -v pre="${scope:+$scope/}" '
		function h(s,  u, i) { split("B K M G T", u, " "); i = 1
			while (s >= 1024 && i < 5) { s /= 1024; i++ }
			return sprintf(i == 1 ? "%d%s" : "%.1f%s", s, u[i]) }
		{ size = ($2 < 0) ? "dir" : h($2)
		  printf "%s%s\t%s  %7s  %s\n", pre, $3, substr($1, 1, 16), size, $3 }'
}

# Byte total of the picked items, using the cached listing of <scope>.
picked_size() { # <scope> <picked-file>
	local key cache
	key=$(printf '%s' "${1:-/}" | md5sum | cut -c1-16)
	cache=$STATE/listings/$key.tsv
	[[ -s $cache ]] || { echo 0; return; }
	awk -F'\t' -v pre="${1:+$1/}" '
		NR == FNR { want[$0] = 1; next }
		$2 >= 0 { p = pre $3
			if (p in want) { t += $2; next }
			for (w in want) if (w ~ /\/$/ && index(p, w) == 1) { t += $2; break } }
		END { printf "%d\n", t }' "$2" "$cache"
}

# ── transfer worker (detached) ───────────────────────────────────────────────
worker() { # <dest> <jobfile> <log>
	local dest=$1 job=$2 log=$3 rc=0 start files=() dirs=() line
	exec >>"$log" 2>&1
	while IFS= read -r line; do
		[[ $line == */ ]] && dirs+=("${line%/}") || files+=("$line")
	done <"$job"

	# One job at a time: parallel jobs only fight over the same rate limit.
	exec 9>"$STATE/lock"
	if ! flock -n 9; then
		notify info "Queued behind a running download…"
		flock 9
	fi
	start=$(date +%s)
	echo "== $(date '+%F %T') → $dest (${#files[@]} files, ${#dirs[@]} folders)"

	# Files land flat in $dest: one copy per source folder, so files from the
	# same folder still transfer in parallel.
	local parent
	if ((${#files[@]})); then
		while IFS= read -r parent; do
			printf '%s\n' "${files[@]}" | awk -v p="$parent" '
				{ d = $0; sub(/[^\/]*$/, "", d); if (d == p) { sub(/.*\//, ""); print } }' >"$job.files"
			echo "-- files from ${parent:-/}"
			rclone copy "${RFAST[@]}" --no-traverse --files-from "$job.files" \
				--stats 30s --stats-one-line -v "$REMOTE${parent%/}" "$dest" || rc=$?
		done < <(printf '%s\n' "${files[@]}" | sed 's|[^/]*$||' | sort -u)
	fi
	# Folders keep only their own name: <dest>/<basename>/...
	for d in "${dirs[@]}"; do
		echo "-- folder $d → ${d##*/}/"
		rclone copy "${RFAST[@]}" --stats 30s --stats-one-line -v \
			"$REMOTE$d" "$dest/${d##*/}" || rc=$?
	done

	local took=$(($(date +%s) - start)) n
	n=$(grep -c ': Copied (new\|: Copied (replaced\|: Multi-thread Copied' "$log" 2>/dev/null)
	echo "== done rc=$rc in ${took}s"
	rm -f "$job" "$job.files"
	if ((rc == 0)); then
		notify info "Downloaded $n file(s) in $((took / 60))m$((took % 60))s → $dest"
	elif grep -q 'rateLimitExceeded\|403' "$log"; then
		notify error "Download hit Drive rate limits (try DRIVEGET_STREAMS=8). Log: Alt-G"
	else
		notify error "Download failed (rc=$rc). Log: Alt-G"
	fi
}

# ── front-end: confirm, ask destination, launch worker ───────────────────────
launch() { # <jobfile> <summary>
	local job=$1 summary=$2 last dest log
	# Flattening can make two picks land on the same name; refuse instead of
	# letting one silently overwrite the other.
	local clash
	clash=$(sed 's|/$||; s|.*/||' "$job" | sort | uniq -d)
	if [[ -n $clash ]]; then
		rm -f "$job"
		die "these names would collide in the destination: ${clash//$'\n'/, }"
	fi

	printf '\n%s%s%s\n' "$C_BOLD" "$summary" "$C_RST"
	awk '{ t = $0; f = (t ~ /\/$/); sub(/\/$/, "", t); n = t; sub(/.*\//, "", n)
		from = substr(t, 1, length(t) - length(n))
		printf "  %s%s  \033[2m← %s\033[0m\n", n, (f ? "/" : ""), (from == "" ? "/" : from) }' "$job" | head -20
	(($(wc -l <"$job") > 20)) && printf '  %s… and %d more%s\n' "$C_DIM" $(($(wc -l <"$job") - 20)) "$C_RST"

	last=$(cat "$STATE/last_dest" 2>/dev/null || echo "$DEFAULT_DEST")
	printf '\n%sDestination (Tab completes, empty/Ctrl-C cancels; files go straight in, folders keep their own name)%s\n' "$C_DIM" "$C_RST"
	IFS= read -r -e -i "$last" -p "${C_CYAN}→ ${C_RST}" dest || exit 0
	dest=${dest%/}
	dest=${dest/#\~/$HOME}
	[[ -n $dest ]] || exit 0
	mkdir -p -- "$dest" || die "cannot create $dest"
	printf '%s\n' "$dest" >"$STATE/last_dest"

	log=$STATE/logs/$(date +%Y%m%d-%H%M%S).log
	ln -sfn "$log" "$STATE/logs/latest"
	nohup setsid "$SELF" --worker "$dest" "$job" "$log" >/dev/null 2>&1 </dev/null &
	notify info "Downloading $(wc -l <"$job") item(s) → $dest"
}

newjob() { mktemp "$STATE/job.XXXXXX"; }

cmd_sel() {
	(($#)) || die "nothing selected"
	local job p rel nd=0 nf=0
	job=$(newjob)
	for p in "$@"; do
		rel=$(to_rel "$p") || { rm -f "$job"; die "not under $MOUNT: $p"; }
		[[ -n $rel ]] || { rm -f "$job"; die "refusing to download the whole TestingLogs root"; }
		if [[ -d $p ]]; then printf '%s/\n' "$rel"; ((nd++)); else printf '%s\n' "$rel"; ((nf++)); fi
	done >"$job"
	launch "$job" "Download $nf file(s), $nd folder(s) from Drive"
}

cmd_pick() {
	command -v fzf >/dev/null || die "fzf not found"
	local scope='' job picked size
	[[ -n ${1:-} ]] && scope=$(to_rel "$1") || true
	list_scope "$scope" >"$STATE/listings/current" || exit 1
	job=$(newjob)
	picked=$(fzf <"$STATE/listings/current" --multi --ansi --delimiter=$'\t' --with-nth=2 \
		--prompt="Drive:/${scope:+$scope/} " \
		--header=$'Tab: mark   Ctrl-A: mark all shown   Ctrl-R: refresh listing   Enter: download\nA marked folder (…/) downloads all of it.' \
		--bind "ctrl-a:select-all,ctrl-r:reload(${SELF@Q} --list ${scope@Q} --refresh)" \
		--height=100% --layout=reverse --no-hscroll) || { rm -f "$job"; exit 0; }
	# Drop entries already covered by a picked folder.
	cut -f1 <<<"$picked" | sort -u | awk '
		{ p[NR] = $0 } END {
			for (i = 1; i <= NR; i++) { keep = 1
				for (j = 1; j <= NR; j++)
					if (i != j && p[j] ~ /\/$/ && index(p[i], p[j]) == 1) { keep = 0; break }
				if (keep) print p[i] } }' >"$job"
	[[ -s $job ]] || { rm -f "$job"; exit 0; }
	size=$(picked_size "$scope" "$job")
	launch "$job" "Download $(wc -l <"$job") item(s), ~$(human "$size") from Drive"
}

cmd_log() {
	[[ -e $STATE/logs/latest ]] || { echo "no downloads yet"; read -rsn1; exit 0; }
	# Live view that closes on the same key that opened it (Alt-G arrives as
	# ESC+G), or q/Esc — so Alt-G works as an open/close toggle.
	clear
	printf '%s── %s  (Alt-G / q / Esc to close) ──%s\n' "$C_DIM" "$(basename -- "$(readlink -f "$STATE/logs/latest")")" "$C_RST"
	tail -n 60 -F "$STATE/logs/latest" 2>/dev/null &
	TAIL_PID=$! # global: the EXIT trap runs after this function's locals are gone
	local k
	trap 'kill $TAIL_PID 2>/dev/null' EXIT
	while IFS= read -rsn1 k; do
		case $k in q | Q | $'\e') read -rsn5 -t 0.05 _ ; break ;; esac
	done
}

# rclone flushes all its directory caches on SIGHUP (no --rc needed).
cmd_refresh() { # [cwd]
	local cwd=${1:-$MOUNT} mp pid
	# Longest fuse.rclone mountpoint containing cwd; else the TestingLogs mount.
	mp=$(awk -v c="$cwd/" '$3 == "fuse.rclone" && index(c, $2 "/") == 1 && length($2) > length(b) { b = $2 }
		END { print b }' /proc/mounts)
	mp=${mp:-$MOUNT}
	pid=$(pgrep -u "$USER" -f "^rclone mount .* $mp( |\$)" | head -1)
	[[ -n $pid ]] || die "no rclone mount process for $mp"
	kill -HUP "$pid" || die "could not signal rclone ($pid)"
	# Picker listings may be just as stale.
	[[ $mp == "$MOUNT" ]] && rm -f "$STATE"/listings/*.tsv
	sleep 0.3
	[[ -n ${YAZI_ID:-} ]] && ya emit-to "$YAZI_ID" plugin driveget reload >/dev/null 2>&1
	notify info "Refreshed ${mp/#$HOME/\~}"
}

case ${1:-} in
--worker) shift; worker "$@" ;;
--list) shift; list_scope "$@" ;;
sel) shift; cmd_sel "$@" ;;
pick) shift; cmd_pick "$@" ;;
log) cmd_log ;;
refresh) shift; cmd_refresh "$@" ;;
*) sed -n '2,16p' "$SELF"; exit 2 ;;
esac
