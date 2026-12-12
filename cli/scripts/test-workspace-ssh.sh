#!/usr/bin/env bash
# Explicit local integration only. One disposable loopback sshd, tmux server and profile.
set -euo pipefail
umask 077
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
cd "$(dirname "$0")/../.."
fixture=$(mktemp -d "$PWD/.openbuff-ssh.XXXXXXXX")
outer="ob-test-${fixture##*.}"
owner=
server=
cleanup() {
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
  if [[ -n $server ]]; then kill "$server" >/dev/null 2>&1 || true; wait "$server" || true; fi
  rm -rf -- "$fixture"
}
trap cleanup EXIT
mkdir -m 700 "$fixture/profile" "$fixture/project files"
root="$fixture/project files"
git init --template= -q "$root"
echo '{"indexing":{"enabled":false},"defaultModel":"fixture/test","providers":{"fixture":{"type":"openai-compatible","models":["test"],"baseURL":"http://127.0.0.1:1/v1"}}}' > "$fixture/profile/openbuff.json"
echo 'workspace SSH test' > "$root/probe.txt"
for key in host client wrong; do ssh-keygen -q -t ed25519 -N '' -f "$fixture/$key"; done
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
sshd=$(command -v sshd)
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
  printf 'export OPENBUFF_PROVIDER_CONFIG=%q\n' "$fixture/profile/openbuff.json"
  printf 'export OPENBUFF_CONFIG_DIR=%q\n' "$fixture/profile"
  printf 'export PATH=%q\n' "$PATH"
  printf 'exec %q ' "${cli[0]}"
  if (( ${#cli[@]} > 1 )); then printf '%q ' "${cli[@]:1}"; fi
  echo '"$@"'
} > "$fixture/openbuff"
chmod 700 "$fixture/openbuff"
target=(test --root "$root" --ssh "$(id -un)@127.0.0.1" --port "$port" --identity "$fixture/client" --remote-cli "$fixture/openbuff")
client=("$fixture/openbuff" workspace-session)
if "${client[@]}" start "${target[@]}" --host-key "$fixture/wrong.pub" --allow-interactive --detached 2>/dev/null; then exit 1; fi
target+=(--host-key "$fixture/host.pub")
if "${client[@]}" start "${target[@]}" --detached 2>/dev/null; then exit 1; fi
"${client[@]}" start "${target[@]}" --detached --allow-interactive || { cat "$fixture/log"; exit 1; }
gate=("$fixture"/profile/state/workspace-sessions/ob-*.sqlite)
owner=$(basename "${gate[0]}" .sqlite)
status() { "${client[@]}" status "${target[@]}"; }
status | grep '"host":"live"'
wait_frame() {
  for i in {1..120}; do
    if tmux -L "$outer" capture-pane -p -t client | grep -Fq "$1"; then return; fi
    sleep .1
  done
  echo "Remote client did not display $1" >&2
  return 1
}
for generation in 2 3 4; do
  recovery=()
  if [[ $generation == 4 ]]; then recovery=(--takeover); fi
  tmux -L "$outer" -f /dev/null new-session -d -s client -x 100 -y 30 "${client[@]}" attach "${target[@]}" --allow-interactive "${recovery[@]}"
  for i in {1..50}; do
    [[ $(tmux -L "$owner" display-message -p -t workspace '#{session_attached}') == 1 ]] && break
    sleep .1
  done
  status | grep -F "\"generation\":$generation,\"state\":\"attached\",\"clients\":1"
  if [[ $generation == 2 ]]; then
    tmux -L "$outer" new-session -d -s rival -x 100 -y 30 "${client[@]}" attach "${target[@]}" --takeover --allow-interactive
    for i in {1..60}; do
      if ! tmux -L "$outer" has-session -t rival 2>/dev/null; then break; fi
      sleep .1
    done
    if tmux -L "$outer" has-session -t rival 2>/dev/null; then echo 'Concurrent client admitted' >&2; exit 1; fi
    status | grep -F '"generation":2,"state":"attached","clients":1'
    wait_frame 'F2 Files'
    tmux -L "$outer" send-keys -t client F2
    wait_frame 'probe.txt'
  elif [[ $generation == 3 ]]; then
    wait_frame 'probe.txt'
    tmux -L "$outer" send-keys -t client F3
    wait_frame 'Local Changes'
    wait_frame 'probe.txt'
    # Drop the client PTY without asking the host to detach.
    tmux -L "$outer" kill-session -t client
    for i in {1..80}; do
      [[ $(tmux -L "$owner" display-message -p -t workspace '#{session_attached}') == 0 ]] && break
      sleep .1
    done
    status | grep '"clients":0,"host":"live"'
    continue
  else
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
    tmux -L "$outer" send-keys -t client Escape
    wait_frame 'T Task terminals'
    tmux -L "$outer" send-keys -t client Escape
    wait_frame 'Agents (F8)'
    mv "$root" "$fixture/original"
    mkdir "$root"
    if status >/dev/null 2>&1; then echo 'Accepted replaced root' >&2; exit 1; fi
    rmdir "$root"
    mv "$fixture/original" "$root"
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
  status | grep '"state":"detached","clients":0'
done
for i in {1..120}; do
  if ! tmux -L "$owner" has-session -t workspace 2>/dev/null; then break; fi
  sleep .1
done
final=$(status)
echo "$final"
if ! grep -q '"state":"stopped".*"cleanup":"confirmed"' <<< "$final"; then
  tmux -L "$owner" list-panes -t workspace -F '#{pane_current_command} #{pane_dead} #{pane_in_mode}'
  tmux -L "$owner" capture-pane -p -t workspace | tail -12
  exit 1
fi
echo 'SSH pin, Files, Changes, Agents, Jobs, terminal controls, competing client, detach, reattach, root replacement and clean exit passed.'
