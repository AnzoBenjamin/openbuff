#!/usr/bin/env bash
# Explicit local integration only. One disposable loopback sshd, tmux server and profile.
set -euo pipefail
umask 077
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR TMUX TMUX_PANE
cd "$(dirname "$0")/../.."
fixture=$(mktemp -d "$PWD/cli/.openbuff-ssh.XXXXXXXX")
outer="ob-test-${fixture##*.}"
owner=
server=
relay=
runtime=
cleanup_fixture() {
  tmux -L "$outer" kill-server >/dev/null 2>&1 || true
  if [[ -n $owner ]] && tmux -L "$owner" has-session -t workspace 2>/dev/null; then
    # A failed assertion can leave Openbuff alive. Wait for its exit callbacks
    # before removing the private database they may still have to update.
    pane_pid=$(tmux -L "$owner" display-message -p -t workspace:0.0 '#{pane_pid}' 2>/dev/null || true)
    tmux -L "$owner" kill-server >/dev/null 2>&1 || true
    for i in {1..60}; do
      if [[ ! $pane_pid =~ ^[1-9][0-9]*$ ]] || ! kill -0 "$pane_pid" 2>/dev/null; then break; fi
      sleep .1
    done
  fi
  if [[ -n $relay ]]; then kill "$relay" >/dev/null 2>&1 || true; wait "$relay" || true; fi
  if [[ -n $server ]]; then kill "$server" >/dev/null 2>&1 || true; wait "$server" || true; fi
  rm -rf -- "$fixture"
  if [[ -n $runtime ]]; then rm -rf -- "$runtime"; fi
}
trap cleanup_fixture EXIT
runtime=$(mktemp -d /tmp/ob-ssh.XXXXXXXX)
export TMUX_TMPDIR="$runtime"
mkdir -m 700 "$fixture/profile" "$fixture/project files" "$fixture/home"
root="$fixture/project files"
git init --template= -q "$root"
echo '{"indexing":{"enabled":false},"defaultModel":"fixture/test","providers":{"fixture":{"type":"openai-compatible","models":["test"],"baseURL":"http://127.0.0.1:1/v1"}}}' > "$fixture/profile/openbuff.json"
echo 'workspace SSH test' > "$root/probe.txt"
for key in host client wrong; do ssh-keygen -q -t ed25519 -N '' -f "$fixture/$key"; done
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
sshd=$(PATH="$PATH:/usr/sbin:/sbin" command -v sshd)
cat > "$fixture/sshd_config" <<CONFIG
ListenAddress 127.0.0.1
Port $port
HostKey $fixture/host
AuthorizedKeysFile $fixture/client.pub
PidFile $fixture/sshd.pid
AllowUsers $(id -un)
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
DisableForwarding yes
PermitUserEnvironment no
PermitUserRC no
UseDNS no
UsePAM no
CONFIG
"$sshd" -D -e -f "$fixture/sshd_config" 2>"$fixture/log" &
server=$!
sleep .3
if ! kill -0 "$server" 2>/dev/null; then cat "$fixture/log"; exit 1; fi
cli=("$(command -v bun)" --no-env-file --no-install "$PWD/cli/src/binary-entry.ts")
if [[ -n ${1:-} ]]; then cli=("$(realpath "$1")"); fi
{
  echo '#!/usr/bin/env bash'
  printf 'exec env -i TERM="${TERM:-xterm-256color}" HOME=%q PATH=%q ' "$fixture/home" "$PATH"
  printf 'OPENBUFF_TELEMETRY=0 DO_NOT_TRACK=1 OPENBUFF_PROVIDER_CONFIG=%q ' "$fixture/profile/openbuff.json"
  printf 'OPENBUFF_CONFIG_DIR=%q TMUX_TMPDIR=%q TMPDIR=%q ' "$fixture/profile" "$runtime" "$runtime"
  printf '%q ' "${cli[0]}"
  if (( ${#cli[@]} > 1 )); then printf '%q ' "${cli[@]:1}"; fi
  echo '"$@"'
} > "$fixture/openbuff"
chmod 700 "$fixture/openbuff"
target=(test --root "$root" --ssh "$(id -un)@127.0.0.1" --port "$port" --identity "$fixture/client" --remote-cli "$fixture/openbuff")
client=("$fixture/openbuff" workspace-session)
if "${client[@]}" start "${target[@]}" --host-key "$fixture/wrong.pub" --allow-interactive --detached 2>/dev/null; then exit 1; fi
target+=(--host-key "$fixture/host.pub")
if "${client[@]}" start "${target[@]}" --detached 2>/dev/null; then exit 1; fi
# Explicitly own the disposable Jobs relay. The tasks request must never start one.
"$fixture/openbuff" --openbuff-local-coordination >"$fixture/relay.log" 2>&1 &
relay=$!
for i in {1..150}; do
  if [[ -f $fixture/profile/state/coordination/standalone/endpoint ]]; then break; fi
  sleep .1
done
if [[ ! -f $fixture/profile/state/coordination/standalone/endpoint ]]; then
  echo 'Fixture Jobs relay failed to start.' >&2
  exit 1
fi
monotonic_ms() { python3 -c 'from time import monotonic_ns; print(monotonic_ns() // 1000000)'; }
report_latency() { printf 'Loopback SSH %s: %d ms\n' "$1" "$(( $(monotonic_ms) - $2 ))"; }
started=$(monotonic_ms)
"${client[@]}" start "${target[@]}" --detached --allow-interactive --share-tasks || { cat "$fixture/log"; exit 1; }
report_latency detached-start "$started"
gate=("$fixture"/profile/state/workspace-sessions/ob-*.sqlite)
owner=$(basename "${gate[0]}" .sqlite)
workspace_status() { "${client[@]}" status "${target[@]}"; }
started=$(monotonic_ms)
workspace_status | grep '"host":"live"'
report_latency status "$started"
# One refused target must not erase a successful but empty snapshot.
if "${client[@]}" tasks "${target[@]}" --and unknown "${target[@]:1}" >"$fixture/tasks.json"; then
  echo 'Task request accepted an unknown session.' >&2
  exit 1
fi
python3 -I -c '
import json, sys
first, second = json.load(open(sys.argv[1]))["hosts"]
assert first["session"] == "test" and first["status"] == "ok" and first["root"] == sys.argv[2]
assert first["jobs"] == [] and first["omitted"] == 0
assert second["session"] == "unknown" and second["status"] == "unavailable" and "jobs" not in second
' "$fixture/tasks.json" "$root"
wait_frame() {
  for i in {1..600}; do
    if [[ $(tmux -L "$outer" capture-pane -p -t client 2>/dev/null) == *"$1"* ]]; then return; fi
    sleep .02
  done
  echo "Remote client did not display $1" >&2
  return 1
}
drop_client() {
  tmux -L "$outer" kill-session -t client
  for i in {1..80}; do
    [[ $(tmux -L "$owner" display-message -p -t workspace '#{session_attached}') == 0 ]] && break
    sleep .1
  done
  workspace_status | grep '"clients":0,"host":"live"'
}
# Read the disposable lifecycle database without changing the host's lease.
terminal_custody() {
  python3 -I -c '
import json, pathlib, sqlite3, sys
uri = pathlib.Path(sys.argv[1]).as_uri() + "?mode=ro"
with sqlite3.connect(uri, uri=True) as db:
    row = db.execute("SELECT record FROM sessions WHERE id=?", ("test",)).fetchone()
record = json.loads(row[0])
assert record["worktreeRoot"] == sys.argv[2]
terminals = [j for j in record["ownedJobs"] if j["jobId"].startswith("terminal:")]
if sys.argv[3] == "released":
    assert not terminals and not record["partialCleanup"]
else:
    terminal, = terminals
    assert terminal["cleanup"] == "running" and terminal["generation"]
    print(terminal["jobId"], terminal["generation"])
' "$fixture/profile/state/workspace-sessions/lifecycle.sqlite" "$root" "$1"
}
terminal_command() {
  tmux -L "$outer" send-keys -t client -l -- "$1"
  tmux -L "$outer" send-keys -t client Enter
}
for generation in 2 3 4 5; do
  recovery=()
  if (( generation >= 4 )); then recovery=(--takeover); fi
  started=$(monotonic_ms)
  tmux -L "$outer" -f /dev/null new-session -d -s client -x 100 -y 30 "${client[@]}" attach "${target[@]}" --allow-interactive "${recovery[@]}"
  case $generation in
    2) wait_frame 'F2 Files' ;;
    3) wait_frame 'probe.txt' ;;
    4) wait_frame 'Local Changes' ;;
    5) wait_frame "OFFLINE_$shell_pid" ;;
  esac
  report_latency "attach-to-frame-$generation" "$started"
  workspace_status | grep -F "\"generation\":$generation,\"state\":\"attached\",\"clients\":1"
  if [[ $generation == 2 ]]; then
    tmux -L "$outer" new-session -d -s rival -x 100 -y 30 "${client[@]}" attach "${target[@]}" --takeover --allow-interactive
    for i in {1..60}; do
      if ! tmux -L "$outer" has-session -t rival 2>/dev/null; then break; fi
      sleep .1
    done
    if tmux -L "$outer" has-session -t rival 2>/dev/null; then echo 'Concurrent client admitted' >&2; exit 1; fi
    workspace_status | grep -F '"generation":2,"state":"attached","clients":1'
    wait_frame 'F2 Files'
    tmux -L "$outer" send-keys -t client F2
    wait_frame 'probe.txt'
  elif [[ $generation == 3 ]]; then
    wait_frame 'probe.txt'
    tmux -L "$outer" send-keys -t client F3
    wait_frame 'Local Changes'
    wait_frame 'probe.txt'
    # Drop the client PTY without asking the host to detach.
    drop_client
    continue
  elif [[ $generation == 4 ]]; then
    wait_frame 'Local Changes'
    wait_frame 'probe.txt'
    tmux -L "$outer" send-keys -t client F4
    wait_frame 'Agents (F8)'
    tmux -L "$outer" send-keys -t client F8
    for i in {1..80}; do
      if tmux -L "$owner" capture-pane -p -t workspace | grep -Fq 'Agents ·'; then break; fi
      sleep .1
    done
    tmux -L "$owner" capture-pane -p -t workspace | grep -Fq 'Agents ·'
    tmux -L "$outer" send-keys -t client Escape
    wait_frame 'Agents (F8)'
    tmux -L "$outer" send-keys -t client F10
    wait_frame 'T Task terminals'
    tmux -L "$outer" send-keys -t client t
    wait_frame 'N New terminal'
    tmux -L "$outer" send-keys -t client n
    wait_frame 'Start a local interactive shell?'
    tmux -L "$outer" send-keys -t client Enter
    wait_frame 'F6 Controls'
    wait_frame 'Running'
    # Split each sentinel so terminal input echo cannot satisfy the assertion.
    started=$(monotonic_ms)
    terminal_command 'saved=$$; test -t 0 && test -t 1 && test -f probe.txt && printf "BEFORE_%s\n" "$saved"'
    for i in {1..500}; do
      frame=$(tmux -L "$outer" capture-pane -p -t client)
      if [[ $frame =~ BEFORE_([1-9][0-9]*) ]]; then shell_pid=${BASH_REMATCH[1]}; break; fi
      sleep .02
    done
    [[ -n ${shell_pid:-} ]] || { echo 'No host PTY output' >&2; exit 1; }
    report_latency command-to-frame "$started"
    custody=$(terminal_custody running)
    terminal_command 'printf "READY_%s\n" "$saved"; i=0; while [ ! -f .release ] && [ "$i" -lt 200 ]; do sleep .1; i=$((i+1)); done; test -f .release && printf "OFFLINE_%s\n" "$saved"'
    wait_frame "READY_$shell_pid"
    drop_client
    [[ $(terminal_custody running) == "$custody" ]]
    touch "$root/.release"
    for i in {1..80}; do
      if [[ $(tmux -L "$owner" capture-pane -p -t workspace) == *"OFFLINE_$shell_pid"* ]]; then break; fi
      sleep .1
    done
    [[ $(tmux -L "$owner" capture-pane -p -t workspace) == *"OFFLINE_$shell_pid"* ]]
    continue
  else
    wait_frame "BEFORE_$shell_pid"
    [[ $(terminal_custody running) == "$custody" ]]
    started=$(monotonic_ms)
    terminal_command 'printf "AFTER_%s_%s\n" "$saved" "$$"'
    wait_frame "AFTER_${shell_pid}_$shell_pid"
    report_latency resumed-command-to-frame "$started"
    terminal_command 'exit 0'
    wait_frame 'Exited (0)'
    wait_frame 'terminal child reaped'
    terminal_custody released
    tmux -L "$outer" send-keys -t client F6
    wait_frame 'Terminal list'
    tmux -L "$outer" send-keys -t client Enter
    wait_frame 'D Forget'
    tmux -L "$outer" send-keys -t client Escape
    wait_frame 'T Task terminals'
    tmux -L "$outer" send-keys -t client Escape
    wait_frame 'Agents (F8)'
    mv "$root" "$fixture/original"
    mkdir "$root"
    if workspace_status >/dev/null 2>&1; then echo 'Accepted replaced root' >&2; exit 1; fi
    if "${client[@]}" tasks "${target[@]}" >/dev/null; then echo 'Observed replaced root' >&2; exit 1; fi
    rmdir "$root"
    mv "$fixture/original" "$root"
    # Changing the grant must fence reads even while the host and relay stay live.
    "${client[@]}" tasks "${target[@]}" >/dev/null
    tmux -L "$owner" set-option -u -t workspace @openbuff-share-tasks
    if "${client[@]}" tasks "${target[@]}" >/dev/null; then echo 'Observed without task grant' >&2; exit 1; fi
    # Exit through the connected terminal so the host receives focus and key events.
    tmux -L "$outer" send-keys -t client C-c
    sleep .25
    if tmux -L "$outer" has-session -t client 2>/dev/null; then
      tmux -L "$outer" send-keys -t client C-c
    fi
    break
  fi
  tmux -L "$outer" send-keys -t client C-b d
  for i in {1..50}; do
    if ! tmux -L "$outer" has-session -t client 2>/dev/null; then break; fi
    sleep .1
  done
  workspace_status | grep '"state":"detached","clients":0'
done
for i in {1..120}; do
  if ! tmux -L "$owner" has-session -t workspace 2>/dev/null; then break; fi
  sleep .1
done
final=$(workspace_status)
echo "$final"
if ! grep -q '"state":"stopped".*"cleanup":"confirmed","partialCleanup":0' <<< "$final"; then
  tmux -L "$owner" list-panes -t workspace -F '#{pane_current_command} #{pane_dead} #{pane_in_mode}'
  tmux -L "$owner" capture-pane -p -t workspace | tail -12
  exit 1
fi
if "${client[@]}" tasks "${target[@]}" >/dev/null; then echo 'Observed stopped host' >&2; exit 1; fi
echo 'SSH pin, Files, Changes, Agents, Jobs, tasks, competing client, detach, PTY continuity, child cleanup, root replacement and clean exit passed.'
