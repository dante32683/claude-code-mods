# shell-guard: sourced before each of Claude's Bash commands. Functions, not
# exported, so they cover the command line Claude wrote and not the scripts
# and programs it starts.

# The tool gives a command no input, but its shell's stdin is a pipe from
# claude.exe that never ends, so a program that reads stdin when it has no file
# argument waits forever: `rg pattern` with no path hung a desktop chat's call.
# Read stdin from an empty file instead (hooks/empty-stdin, which must stay
# empty); pipes and heredocs in the command still work. Not /dev/null: Windows
# reports NUL as a console device, so Python 3.14 starts its REPL on it and spins
# a core forever, and `python -I` ignores the PYTHON_BASIC_REPL setting that
# prevents that (an empty heredoc is no help: bash turns it into /dev/null). Not
# `< <(:)` either: that forks a subshell, ~45 ms on every command.
#
# Nothing in this file may fork ($(...), <(...), or a pipe) or run a program,
# since it runs before every one of Claude's commands; each fork costs ~45 ms
# on Git Bash (2026-12-01).
__bf_hooks=${BASH_SOURCE[0]%[/\\]*}
exec <"$__bf_hooks/empty-stdin"
# Keep a handle on that empty stdin, so rg can tell the tool's empty stdin from
# real input (a pipe or a redirect into it).
exec {__BF_IN}<&0

# rg is a native Windows program, so Git Bash rewrites any argument that
# starts with / into a Windows path first: the pattern "/api/v1" becomes
# "C:/Program Files/Git/api/v1" and the search silently finds nothing. Turn
# that rewriting off and convert only arguments that name an existing path.
rg() {
  local args=() a
  for a in "$@"; do
    if [[ $a == /?* && $a != /[A-Za-z] && -e $a ]]; then
      args+=("$(cygpath -m -- "$a")")
    else
      args+=("$a")
    fi
  done
  # With no path, rg searches stdin whenever stdin is a pipe, so on the tool's
  # closed pipe a plain `rg pattern` searched nothing and silently found nothing
  # (seen 2026-11-10 with -g '*.kt'). Hand it NUL instead, which rg treats as no
  # input and searches the current folder. Piped or redirected input still goes in.
  if [[ -n ${__BF_IN-} && /dev/stdin -ef /dev/fd/$__BF_IN ]]; then
    MSYS2_ARG_CONV_EXCL='*' command rg "${args[@]}" </dev/null
    return
  fi
  MSYS2_ARG_CONV_EXCL='*' command rg "${args[@]}"
}

# adb is native too, so the same rewriting turns phone paths like /sdcard/x
# into C:/Program Files/Git/sdcard/x. Turn it off. Only push, pull, and the
# install commands take laptop paths, so only theirs are converted, and only
# when they exist here; `adb shell ls /tmp` keeps the phone's /tmp.
adb() {
  local args=() a sub='' local_paths='' skip=''
  for a in "$@"; do
    if [[ -n $skip ]]; then
      skip=''
    elif [[ -z $sub && $a == -[stHPL] ]]; then
      skip=1 # global options that take a value: -s serial, -t id, -H host, -P port, -L socket
    elif [[ -z $sub && $a != -* ]]; then
      sub=$a
      case $sub in push | pull | install | install-multiple | install-multi-package | sideload) local_paths=1 ;; esac
    fi
    if [[ -n $local_paths && $a == /?* && $a != /[A-Za-z] && -e $a ]]; then
      args+=("$(cygpath -m -- "$a")")
    else
      args+=("$a")
    fi
  done
  MSYS2_ARG_CONV_EXCL='*' command adb "${args[@]}"
}

# gh is native too. In `gh api` the rewriting turns the endpoint /repos/x into
# C:/Program Files/Git/repos/x ("invalid API endpoint") and field values like
# -f path=/docs into Windows paths. For `gh api` only, turn it off and convert
# only local files that exist: an --input file or a -F key=@file value. Other
# gh commands keep the default rewriting, since their / arguments are local
# paths, some not made yet (gh repo clone x /c/new).
gh() {
  if [[ ${1-} != api ]]; then
    command gh "$@"
    return
  fi
  local args=() a
  for a in "$@"; do
    if [[ $a == /?* && $a != /[A-Za-z] && -e $a ]]; then
      a=$(cygpath -m -- "$a")
    elif [[ $a == ?*=@/?* && -e ${a#*=@} ]]; then
      a="${a%%=@*}=@$(cygpath -m -- "${a#*=@}")"
    fi
    args+=("$a")
  done
  MSYS2_ARG_CONV_EXCL='*' command gh "${args[@]}"
}

# Windows tools that take /switches (powercfg /change, schtasks /create, reg
# add /v) get the same rewriting: Git Bash turns /change into
# C:/Program Files/Git/change and the tool says "Invalid Parameters". Turn it
# off for them and convert only arguments that name an existing path, to the
# backslash form these tools expect.
__win_switch_tool() {
  local tool=$1 args=() a
  shift
  for a in "$@"; do
    if [[ $a == /?* && $a != /[A-Za-z] && -e $a ]]; then
      args+=("$(cygpath -w -- "$a")")
    else
      args+=("$a")
    fi
  done
  MSYS2_ARG_CONV_EXCL='*' command "$tool" "${args[@]}"
}
for __t in powercfg schtasks reg sc netsh taskkill icacls robocopy bcdedit wevtutil; do
  eval "$__t() { __win_switch_tool $__t \"\$@\"; }"
done
unset __t

# `pwsh -Command -` reads its script from stdin a line at a time, like a prompt,
# and silently skips a multi-line block (foreach { ... }, if/else) that no blank
# line follows: it printed nothing and exited 0 (2026-11-12). So a script piped in
# that way runs from a temp file instead, which PowerShell parses whole. The added
# last line keeps -Command's exit status (1 when the last statement failed); -File
# alone would exit 0.
__bf_ps() {
  local exe=$1 args=() piped='' i f rc
  shift
  local all=("$@")
  for ((i = 0; i < ${#all[@]}; i++)); do
    if [[ -z $piped && ${all[i],,} =~ ^--?c(o(m(m(a(n(d)?)?)?)?)?)?$ && ${all[i + 1]-} == - ]]; then
      piped=1
      ((i++))
    else
      args+=("${all[i]}")
    fi
  done
  if [[ -z $piped ]]; then
    command "$exe" "$@"
    return
  fi
  f=$(mktemp --suffix=.ps1) || return
  { cat; printf '\nif (-not $?) { exit 1 }\n'; } >"$f"
  command "$exe" "${args[@]}" -File "$(cygpath -w -- "$f")"
  rc=$?
  rm -f -- "$f"
  return $rc
}
pwsh() { __bf_ps pwsh "$@"; }
powershell() { __bf_ps powershell "$@"; }

# sed -i exits 0 even when its script matched nothing. With -i, fail when
# none of the files it was given changed.
sed() {
  local inplace='' skip='' a before
  local files=()
  for a in "$@"; do
    if [[ -n $skip ]]; then skip=''; continue; fi
    case $a in
      -i* | --in-place*) inplace=1 ;;
      -e | -f | -l | --expression | --file | --line-length) skip=1 ;;
      --*) ;;
      -*i*) inplace=1 ;;
      -*[ef]) skip=1 ;;
      -*) ;;
      *) [[ -f $a ]] && files+=("$a") ;;
    esac
  done
  if [[ -z $inplace || ${#files[@]} -eq 0 ]]; then
    command sed "$@"
    return
  fi
  before=$(md5sum -- "${files[@]}")
  command sed "$@" || return
  [[ $(md5sum -- "${files[@]}") != "$before" ]] && return 0
  echo "sed: the script matched nothing; no change in ${files[*]}" >&2
  # A \n in the script only matches with -z: sed reads one line at a time.
  [[ $* == *'\n'* ]] && echo "sed: it reads one line at a time, so a \\n in a pattern never matches; use edits for text over several lines" >&2
  return 1
}

# The tools in bin/, as functions that run their Python straight away: going
# through the bin/ launcher would start another bash first (~0.3 s). Usage is in
# each script's header (or `TOOL --help`):
#   edits         exact-text edits from a quoted heredoc, all or nothing
#   rx            run a script on another machine from a quoted heredoc
#   ff            find files by name from an index
#   publish       push a shared checkout's commits without touching others' edits
#   outside       run PowerShell outside the Claude desktop app's MSIX package
#   screen-color  turn Windows auto color management off and back
# rx, outside, and screen-color take their arguments as written (no Git Bash
# path rewriting), as their launchers do.
__bf_bin=$__bf_hooks/../bin
edits() { python "$__bf_bin/edits.py" "$@"; }
ff() { python "$__bf_bin/ff.py" "$@"; }
publish() { python "$__bf_bin/publish.py" "$@"; }
rx() { MSYS2_ARG_CONV_EXCL='*' python "$__bf_bin/rx.py" "$@"; }
outside() { MSYS2_ARG_CONV_EXCL='*' python "$__bf_bin/outside.py" "$@"; }
screen-color() { MSYS2_ARG_CONV_EXCL='*' python "$__bf_bin/screen_color.py" "$@"; }

# The bin/ launchers go on PATH too, so the scripts Claude runs find them. Since
# the Claude Code 2.1.318 update a plugin's bin/ is no longer on the Bash tool's
# PATH, which broke bare `ff` and any script that calls rx. PATH needs the Git
# Bash form (/c/...), since a C: drive's colon would split the entry.
__bf_path=${__bf_bin//\\//}
[[ $__bf_path =~ ^([A-Za-z]):(/.*)$ ]] && __bf_path=/${BASH_REMATCH[1],,}${BASH_REMATCH[2]}
[[ :$PATH: == *":$__bf_path:"* ]] || export PATH="$__bf_path:$PATH"
unset __bf_path
