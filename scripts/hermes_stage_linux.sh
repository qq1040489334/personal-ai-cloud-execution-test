#!/usr/bin/env bash
# Prepare the integration test on a disposable standard Linux Actions runner.
set -euo pipefail
test "$RUNNER_OS" = Linux && test "$RUNNER_ARCH" = X64
test "$GITHUB_REPOSITORY" = qq1040489334/personal-ai-cloud-execution-test
test "$GITHUB_EVENT_NAME" = workflow_dispatch && test "$GITHUB_RUN_ATTEMPT" = 1
test "$GITHUB_REF" = refs/heads/main
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0])>=22?0:1)'; then
  bindir=$(find "$RUNNER_TOOL_CACHE/node" -path '*/22.*/x64/bin' -type d | sort -V | tail -1)
  test -x "$bindir/node"
  export PATH="$bindir:$PATH"
  echo "$bindir" >> "$GITHUB_PATH"
fi
node --version
w="$RUNNER_TEMP/hermes-stage"
mkdir -m 700 "$w" "$w/bin" "$w/native" "$w/transport"
touch "$w/native/.synthetic-only"
repo=$PWD
cd "$w"
fetch() {
  curl -fLsS --retry 2 --max-time 210 -o "$1" "https://github.com/$2"
  echo "$3  $1" | sha256sum --check -
}
fetch tunnel.zip openai/tunnel-client/releases/download/v0.0.23/tunnel-client-v0.0.23-linux-amd64.zip efec9415c4a565f569d93cb535782428bf53d0ec9566afbb80a352e8525c192f
unzip -q -j tunnel.zip -d transport
chmod 700 transport/tunnel-client transport/cloudflared
transport/tunnel-client run --help >client-help.txt 2>&1
grep -q 'control-plane.api-key' client-help.txt
grep -q 'health.url-file' client-help.txt
rm tunnel.zip
fetch uv.tar.gz astral-sh/uv/releases/download/0.13.15/uv-x86_64-unknown-linux-gnu.tar.gz 0bfe1e1319fcf977189b2cae1e39de6525f9412714a580b5c6d209d03e7dceab
tar xzf uv.tar.gz --strip-components=1 -C bin
# Do not carry checkout or Actions credentials into the environment of any bot.
git init -q agent
git -C agent fetch -q --depth=1 https://github.com/NousResearch/hermes-agent.git 8153953654574f8624dc3652b1df7162ead425a8
git -C agent checkout -q --detach FETCH_HEAD
test "$(git -C agent rev-parse HEAD)" = 8153953654574f8624dc3652b1df7162ead425a8
bin/uv sync --directory agent --frozen --python 3.14 --no-dev --no-install-project --quiet
npm install --prefix "$w/tools" --no-audit --no-fund --ignore-scripts --no-package-lock miniflare@5.20260926.1-alpha
fetch ollama.tar.zst ollama/ollama/releases/download/v0.40.22/ollama-linux-amd64.tar.zst 6145ff43ff5238ad5ff4ddec271f45ab87e6f068dd6be8c288b95417e78c4bc2
tar --zstd -xf ollama.tar.zst
rm ollama.tar.zst
export OLLAMA_HOST=http://127.0.0.1:11643 OLLAMA_MODELS="$w/models" OLLAMA_NO_CLOUD=1
# Original distribution manifest from registry.ollama.ai/v2/library/granite3.3/manifests/2b.
# Pin the actual content, never the local serialization produced by a CLI pull.
python3 - <<'PY'
from pathlib import Path
import hashlib, json, subprocess, os
def verify(ok):
    if not ok:
        raise SystemExit("Pinned model verification failed")
data=b'{"schemaVersion":2,"mediaType":"application/vnd.docker.distribution.manifest.v2+json","config":{"mediaType":"application/vnd.docker.container.image.v1+json","digest":"sha256:f9ed27df66e9a0484b0bc04ae1cbcea5a2a0216ad2b0b673a63b9b8a120d06f1","size":417},"layers":[{"mediaType":"application/vnd.ollama.image.model","digest":"sha256:ac71e9e32c0bea919b409c5918f69ca74339854b0319c5065e4e9fb6d95c4852","size":1545303328,"from":"/Users/ollama/.ollama/models/blobs/sha256-ac71e9e32c0bea919b409c5918f69ca74339854b0319c5065e4e9fb6d95c4852"},{"mediaType":"application/vnd.ollama.image.template","digest":"sha256:3da071a01bbe5a1aa1e9766149ff67ed2b232f63d55e6ed50e3777b74536a67f","size":6560},{"mediaType":"application/vnd.ollama.image.license","digest":"sha256:4a99a6dd617d9f901f29fe91925d5032600fcd78f315a9fa78c1667c950a3a5f","size":11332}]}'
verify(hashlib.sha256(data).hexdigest()=="07bd1f170855240f9e162bf54ea494a8bc1c73d8cbd1365d7fccbeb7d2504947")
root=Path(os.environ["OLLAMA_MODELS"])
manifest=json.loads(data)
layers=[manifest["config"], *manifest["layers"]]
verify(len(layers)==4)
blobs=root/"blobs"
blobs.mkdir(parents=True,exist_ok=True)
for layer in layers:
    tag=layer["digest"]
    dest=blobs/tag.replace(":","-")
    subprocess.run(["curl","-fsSL","--proto","=https","--proto-redir","=https","--retry","2","--max-time","160",
        "-o",str(dest),"https://registry.ollama.ai/v2/library/granite3.3/blobs/"+tag],check=True)
    verify(dest.stat().st_size==layer["size"])
    h=hashlib.sha256()
    with dest.open("rb") as f:
        for block in iter(lambda:f.read(1048576),b""):
            h.update(block)
    verify("sha256:"+h.hexdigest()==tag)
    print(layer["mediaType"],layer["size"],tag,"OK",flush=True)
path=root/"manifests/registry.ollama.ai/library/granite3.3/2b"
path.parent.mkdir(parents=True,exist_ok=True)
with path.open("xb") as f:
    f.write(data)
verify(path.read_bytes()==data)
PY
# Start and check the model in the same runner path in both modes.
cd "$repo"
export BH_MF="$w/tools/node_modules/miniflare"
node --test --test-name-pattern='early: isolate Hermes' tests/test_early_task_run.cjs
node tests/hermes_stage.test.mjs
env -i HOME="$w/native" HERMES_HOME="$w/native" PYTHONPATH="$repo/src:$repo/scripts:$w/agent" \
 PATH="$PATH" HERMES_DISABLE_LAZY_INSTALLS=1 HERMES_NO_UPDATE_CHECK=1 HF_HUB_OFFLINE=1 \
 "$w/agent/.venv/bin/python" -B -c 'from hermes_cli import kanban_db; from hermes_cli.kanban_db_connect import connect; from run_agent import AIAgent; from hermes_internal import validate; print("Hermes and ledger imports OK")'
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
echo "BH_MF=$BH_MF" >> "$GITHUB_ENV"
echo 'STAGE_DEPENDENCIES_OK'
