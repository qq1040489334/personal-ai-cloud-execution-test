"""Hermes consumer of the existing gpt_task event. Synthetic, read-only isolation only."""
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
import uuid
from contextlib import closing

from task_contract import evaluate

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from personal_ai_execution.hermes_orchestration import build_hermes_result_envelope, compute_evidence_hash

OWNER = "hermes"
OPS = {"lower": ("editor", "Convert this ASCII word to lowercase"),
       "upper": ("editor", "Convert this ASCII word to uppercase"),
       "length": ("counter", "Count the letters of this word, decimal digits only")}
REVIEW = "evidence:independent-review"
ENGINEERING = "engineering:atomic-claim"
SCOPES = {"text", "count", "codex-review", "codex-engineering"}
SCOPE = {"editor": "text", "counter": "count"}


def packed(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def validate(c):
    if (evaluate(c) or c.get("mode") != "readonly" or c["expected_files"] or
            c.get("risk_level") != "LOW" or c.get("route") != "hermes-isolated-v1" or
            not re.fullmatch(r"bh-[a-f0-9]{32}", c["task_id"]) or
            not re.fullmatch(r"(?:moon|chatgpt|lab):[A-Za-z0-9_-]{6,128}", c["brain_source"]) or
            set(c) != {"task_id","mode","expected_files","goal","instructions","risk_level",
                       "acceptance","route","brain_source","permissions"} or
            not isinstance(c["goal"], str) or not 1 <= len(c["goal"].strip()) <= 240 or
            not isinstance(c["permissions"], list) or not set(c["permissions"]) <= SCOPES or
            not 1 <= len(c["instructions"]) <= 3 or len(c["acceptance"]) > 4):
        raise ValueError("INVALID_ISOLATED_CONTRACT")


def plan(c):
    groups, checks = {}, {}
    for item in c["instructions"]:
        if not isinstance(item, str) or not re.fullmatch(r"[a-z]{1,16} [a-zA-Z]{1,24}", item):
            return {}, {}, "UNSUPPORTED_INSTRUCTION"
        op, word = item.split()
        if op not in OPS:
            return {}, {}, "NO_INTERNAL_ROLE: " + op
        role = OPS[op][0]
        if SCOPE[role] not in c["permissions"]:
            return {}, {}, "SCOPE_DENIED: " + role
        if any(op in g for g in groups.values()):
            return {}, {}, "DUPLICATE_OPERATION"
        groups.setdefault(role, {})[op] = word
    for condition in c["acceptance"]:
        if condition in (REVIEW, ENGINEERING):
            continue
        if not re.fullmatch(r"[a-z]+=[a-zA-Z0-9!?.-]{1,32}", condition):
            return {}, {}, "UNSUPPORTED_CHECK"
        op, expected = condition.split("=")
        if op in checks:
            return {}, {}, "DUPLICATE_CHECK"
        checks[op] = expected
    if set(checks) != {op for group in groups.values() for op in group}:
        return {}, {}, "CHECK_SCOPE_MISMATCH"
    if REVIEW in c["acceptance"] and ENGINEERING in c["acceptance"]:
        return {}, {}, "AMBIGUOUS_ESCALATION"
    return groups, checks, None


def bot_failure_code(exc):
    # No exception text, paths, model responses or credentials in public evidence.
    if isinstance(exc, ValueError) and "below the minimum" in str(exc) and "required by Hermes Agent" in str(exc):
        return "MODEL_CONTEXT_BELOW_MINIMUM"
    if isinstance(exc, RuntimeError) and str(exc) in {"UNEXPECTED_TOOL", "NO_VERIFIED_REPLY",
                                                      "LOCAL_MODEL_REQUIRED", "INVALID_MODEL"}:
        return str(exc)
    return "UNCLASSIFIED"


def ask_bot(tid, role, operations, feedback):
    from run_agent import AIAgent
    host = os.environ["OLLAMA_HOST"]
    if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]{4,5}", host):
        raise RuntimeError("LOCAL_MODEL_REQUIRED")
    model = os.environ["BH_MODEL"]
    if not re.fullmatch(r"[A-Za-z0-9._:/-]+", model) or "cloud" in model.lower():
        raise RuntimeError("INVALID_MODEL")
    session = f"{role}-{uuid.uuid4().hex}"
    bot = AIAgent(provider="custom", base_url=host+"/v1", api_key="local-only", model=model,
                  parent_session_id=tid, session_id=session, side_agent=True, enabled_toolsets=[],
                  skip_memory=True, skip_context_files=True, skip_background_review=True,
                  checkpoints_enabled=False, fallback_model={}, quiet_mode=True,
                  max_iterations=1, max_tokens=96, request_overrides={"temperature": 0})
    if bot.tools:
        raise RuntimeError("UNEXPECTED_TOOL")
    prompt = "\n".join(f"{OPS[op][1]}: {word}" for op,word in operations.items())
    if feedback:
        prompt += "\nCorrection required. " + feedback
    reply = bot.run_conversation(prompt, task_id=tid, system_message=(
        "You are the Hermes "+role+" subagent. Return just the answers, one per line in order, "
        "no labels, reasoning, quotes or formatting. Apply any correction to the original output."))
    if (not reply.get("completed") or reply.get("failed") or not reply.get("final_response")
            or reply.get("session_id") != session or reply.get("api_calls") != 1):
        raise RuntimeError("NO_VERIFIED_REPLY")
    raw = reply["final_response"]
    return dict(role=role, session_id=session, turn_id=reply.get("turn_id"), model=model,
                provider="local-ollama", runtime="Hermes.AIAgent", api_calls=reply["api_calls"],
                input_tokens=reply["input_tokens"], output_tokens=reply["output_tokens"],
                operations=list(operations), prompt=prompt, content=raw, sha256=digest(raw))


def inspect_output(artifact, checks):
    if (not artifact.get("turn_id") or not artifact.get("session_id") or
            digest(artifact["content"]) != artifact.get("sha256")):
        return "UNSURE", "Missing or inconsistent execution evidence"
    expected = "\n".join(checks[op] for op in artifact["operations"])
    raw = artifact["content"]
    if raw == expected:
        return "PASS", "exact text and execution evidence verified"
    if expected.startswith(raw) and expected[len(raw):] in ("!", ".", "?"):
        issue = "Append a trailing "+repr(expected[-1])+" to your answer."
    else:
        issue = f"Expected {expected!r}, got {raw!r}. Correct the output exactly."
    return "FAIL", issue


def offline_codex(request):
    """Opt-in local CLI only. No account config, API keys, plugins or cloud endpoint."""
    exe = os.getenv("BH_CODEX")
    host = os.environ["OLLAMA_HOST"]
    if (not exe or not Path(exe).is_file() or os.environ.get("CODEX_OSS_BASE_URL") != host+"/v1"
            or os.environ.get("OLLAMA_NO_CLOUD") != "1"):
        raise RuntimeError("CODEX_INTERFACE_UNAVAILABLE")
    cmd = [exe,"exec","--oss","--local-provider","ollama","-m",os.environ["BH_MODEL"],
           "--sandbox","read-only","--skip-git-repo-check","--ephemeral","--json",
           "-c","features.shell_tool=false","-c","model_context_window=16384","-"]
    # Do not grant the CLI access to the native board via its working directory.
    cwd = Path(os.environ["BH_ISOLATED_ROOT"])/"cli"/uuid.uuid4().hex
    cwd.mkdir(parents=True)
    role = cwd/"role.txt"
    role.write_text("You are a read-only reviewer of synthetic tickets. Use no tools. "
                    "Only answer the narrow request, quoting its task_id first. Never close tasks.")
    cmd[-1:] = ["-c","model_instructions_file="+json.dumps(role.as_posix()),"-"]
    env = {k: v for k,v in os.environ.items() if k in (
        "WINDIR","SYSTEMROOT","COMSPEC","PATH","PATHEXT","SYSTEMDRIVE","TEMP","TMP",
        "OLLAMA_HOST","OLLAMA_NO_CLOUD","CODEX_OSS_PORT","CODEX_OSS_BASE_URL",
        "NO_PROXY","HTTP_PROXY","HTTPS_PROXY","HOME","USERPROFILE","APPDATA","LOCALAPPDATA")}
    env["CODEX_HOME"] = str(cwd)
    cmd[-1:] = ["--output-last-message",str(cwd/"answer.txt"),"-"]
    envelope = packed(request)
    p = subprocess.run(cmd, cwd=cwd, env=env, input="Use no tools. Only analyze this synthetic "
        "request. Never close the ticket.\n"+envelope+"\nMandatory response format: "
        +request["task_id"]+" followed by a space and the answer (at most 50 words).",
        capture_output=True, timeout=520, encoding="utf-8")
    events = [json.loads(line) for line in p.stdout.splitlines() if line.strip()]
    threads = [e["thread_id"] for e in events if e["type"]=="thread.started"]
    items = [e["item"] for e in events if e["type"]=="item.completed"]
    outputs = [i["text"] for i in items if i["type"]=="agent_message"]
    final = (cwd/"answer.txt").read_text(encoding="utf-8").strip() if (cwd/"answer.txt").is_file() else ""
    ids = set(re.findall(r"\bbh-[a-zA-Z0-9_-]+", final))
    checks = dict(exit=p.returncode==0, thread=len(threads)==1,
        answer=bool(final and outputs and outputs[-1].strip()==final),
        identity=ids=={request["task_id"]},
        no_tools=all(i["type"] in ("agent_message","reasoning","error") for i in items),
        ended=sum(e["type"]=="turn.completed" for e in events)==1
              and not any(e["type"] in ("turn.failed","error") for e in events))
    diagnostics=[i.get("message","unclassified")[:240] for i in items if i["type"]=="error"]
    audit = dict(task_id=request["task_id"], request_sha256=digest(envelope), exit=p.returncode,
                 checks=checks, threads=threads, items=[i["type"] for i in items],
                 event_types=[e["type"] for e in events], final_sha256=digest(final),
                 diagnostic_count=len(diagnostics))
    (cwd/"diagnostics.json").write_text(packed(diagnostics), encoding="utf-8")
    (cwd/"audit.json").write_text(packed(audit), encoding="utf-8")
    if not all(checks.values()):
        raise RuntimeError("CODEX_RECEIPT_UNVERIFIED: "+",".join(k for k,v in checks.items() if not v))
    return dict(task_id=request["task_id"], thread_id=threads[0], executor="Codex CLI --oss",
                model=os.environ["BH_MODEL"], request_sha256=digest(packed(request)),
                content=final, sha256=digest(final), exit=p.returncode, diagnostic_count=len(diagnostics),
                events=[e for e in events if e["type"] in ("thread.started","turn.started","turn.completed")])


def run(c, board, *, repair_review=False):
    validate(c)
    from hermes_cli import kanban_db as db
    tid, origin = c["task_id"], c["brain_source"]
    body = packed(c)
    # Native create_task checks idempotency before its own write transaction.
    # Serialize that lookup too, including archived cards and re-deliveries.
    with db.write_txn(board):
        rows = board.execute("SELECT id FROM tasks WHERE idempotency_key=?", (tid,)).fetchall()
        if len(rows)>1 or (repair_review and not rows):
            raise ValueError("AMBIGUOUS_OR_MISSING_CARD")
        card = rows[0][0] if rows else db.create_task(
            board, title=c["goal"], body=body, assignee=OWNER, created_by=origin,
            workspace_kind="scratch", idempotency_key=tid, max_retries=0)
        task = db.get_task(board,card)
    if task.body != body or task.created_by != origin:
        raise ValueError("TASK_ID_CONFLICT")
    saved = None
    if repair_review:
        # Only the explicit offline diagnostic may revisit an unverified, read-only
        # escalation. A normal redelivery never unblocks or starts another model.
        if task.status != "blocked" or not origin.startswith("lab:"):
            raise ValueError("NO_BLOCKED_LAB_REVIEW")
        records = [json.loads(m.body) for m in db.list_comments_after(board,card) if m.author==OWNER]
        saved = records[-1]["value"]
        prev = saved["evidence"]["history"]
        if (saved["task_id"] != tid or saved["contract_sha256"] != digest(body)
                or saved["execution_summary"] not in ("CODEX_RECEIPT_UNVERIFIED","CODEX_UNAVAILABLE")
                or prev[-2]["event"] != "escalation_requested"
                or any(x["event"] in ("codex_receipt","recheck_escalation_only") for x in prev)
                or saved["artifacts"] != prev[-2]["request"]["previous"]
                or any(digest(a["content"])!=a["sha256"] for a in saved["artifacts"])):
            raise ValueError("REVIEW_REPAIR_NOT_ALLOWED")
        if not db.unblock_task(board,card):
            raise RuntimeError("RECONCILE_EXISTING_CLAIM")
        task = db.get_task(board,card)
    if task.status == "ready" and (saved or not db.latest_run(board,card)):
        claimed = db.claim_task(board, card, claimer=OWNER, ttl_seconds=1500)
    else:
        claimed = None
    if not claimed:
        # A retry can only read the committed run, never re-execute an uncertain claim.
        previous = db.latest_run(board, card)
        receipt = (previous.metadata or {}).get("receipt") if previous else None
        if receipt and task.status == "review" and receipt["task_id"] == tid:
            return receipt
        if task.status in ("blocked","triage"):
            records = [json.loads(m.body) for m in db.list_comments_after(board,card) if m.author==OWNER]
            if records and records[-1].get("event")=="receipt":
                return records[-1]["value"]
        raise RuntimeError("RECONCILE_EXISTING_CLAIM")
    rid = claimed.current_run_id
    artifacts, history = [], []

    def log(event, **fields):
        row = dict(task_id=tid, native_id=card, run_id=rid, event=event, at_ns=str(time.time_ns()), **fields)
        db.add_comment(board, card, OWNER, packed(row))
        history.append(row)

    def finish(status, why):
        log("handoff" if status!="BLOCKED" else "blocked", reason=why, to=origin)
        receipt = build_hermes_result_envelope(
            task_id=tid, worker_id=OWNER, lease_id=f"{card}/{rid}", executor_identity="hermes-internal",
            task_state={"PASS":"TASK_STATE_COMPLETED","BLOCKED":"TASK_STATE_CANCELED",
                        "FAIL":"TASK_STATE_FAILED","REVIEW":"TASK_STATE_COMPLETED"}[status],
            status=status, artifacts=artifacts, summary=why, execution_summary=why,
            tests=c["acceptance"], brain_source=origin,
            contract_sha256=digest(body), native_id=card, run_id=rid, evidence={"history":history},
            brain_review="PENDING", closed=False)
        if status == "BLOCKED":
            db.add_comment(board,card,OWNER,packed({"event":"receipt","value":receipt}))
            ok = db.block_task(board,card,reason=why,expected_run_id=rid)
        else:
            ok = db.request_review(board,card,summary=why,metadata={"receipt":receipt},
                                   expected_run_id=rid)
        if not ok:
            raise RuntimeError("RECEIPT_NOT_COMMITTED")
        return receipt

    def escalate(kind, reason):
        scope = ("Independently verify the supplied outputs against the acceptance checks. "
                 "Give a verdict and one reason." if kind=="review" else
                 "Propose a single atomic SQLite conditional UPDATE replacing a racy "
                 "SELECT status followed by UPDATE on tasks(id,status). Only claim a ready row "
                 "by id and return its id. No execution.")
        req = dict(task_id=tid, kind=kind, reason=reason, scope=scope,
                   previous=artifacts.copy(), acceptance=c["acceptance"])
        if "codex-"+kind not in c["permissions"]:
            return finish("BLOCKED", "CODEX_SCOPE_DENIED: "+kind)
        log("escalation_requested", request=req)
        try:
            response = offline_codex(req)
        except (OSError, RuntimeError, subprocess.TimeoutExpired, ValueError, KeyError) as exc:
            return finish("BLOCKED", str(exc) if type(exc) is RuntimeError else "CODEX_UNAVAILABLE")
        log("codex_receipt", thread_id=response["thread_id"], sha256=response["sha256"])
        artifacts.append(response)
        return finish("REVIEW", "Codex CLI response attached; original Brain decision pending")

    log("claimed", executor=OWNER)
    if saved:
        request = prev[-2]["request"]
        history[:0] = prev
        artifacts.extend(saved["artifacts"])
        log("recheck_escalation_only", original_run=saved["run_id"], prior_hash=saved["evidence_hash"])
        return escalate(request["kind"],request["reason"])
    groups, checks, error = plan(c)
    if error:
        return finish("BLOCKED", error)
    for role, operations in groups.items():
        subtask = tid+"/"+role
        feedback = ""
        for attempt in (1,2):
            log("assigned", subtask=subtask, role=role, attempt=attempt, operations=list(operations))
            try:
                result = ask_bot(tid,role,operations,feedback)
            except Exception as exc:
                log("bot_error", error_class=type(exc).__name__, code=bot_failure_code(exc), role=role)
                return finish("BLOCKED","INTERNAL_BOT_UNAVAILABLE: "+role)
            result.update(task_id=tid, subtask=subtask, attempt=attempt)
            artifacts.append(result)
            log("executed", subtask=subtask, session_id=result["session_id"], sha256=result["sha256"])
            verdict, detail = inspect_output(result,checks)
            log("checked", subtask=subtask, verdict=verdict, detail=detail, attempt=attempt)
            if verdict=="PASS":
                break
            if verdict=="UNSURE":
                return escalate("review", detail)
            if attempt==2:
                return finish("FAIL", detail)
            log("returned", subtask=subtask, issue=detail)
            feedback = detail
    log("aggregated", roles=list(groups), outputs=[a["sha256"] for a in artifacts])
    if REVIEW in c["acceptance"]:
        return escalate("review","No independent witness for the required check")
    if ENGINEERING in c["acceptance"]:
        return escalate("engineering","Internal text and counting roles cannot repair atomic SQL claim")
    return finish("PASS","All local acceptance checks passed; original Brain review pending")


def read_receipt(c, root, *, include_progress=False):
    """Rehydrate an existing run without importing a bot, claiming a task or opening a writer."""
    validate(c)
    root = Path(root).resolve()
    path = root / "board.db"
    if not (root / ".synthetic-only").is_file() or not path.is_file() or path.resolve().parent != root:
        raise RuntimeError("ISOLATION_REQUIRED")
    with closing(sqlite3.connect(path.as_uri()+"?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        cards = db.execute("SELECT id,body,status,created_by,current_run_id,claim_lock,claim_expires "
                           "FROM tasks WHERE idempotency_key=?",
                           (c["task_id"],)).fetchall()
        if len(cards) != 1:
            raise ValueError("AMBIGUOUS_OR_MISSING_CARD")
        card, body, status, creator, current, owner, expires = cards[0]
        if body != packed(c) or creator != c["brain_source"]:
            raise ValueError("TASK_ID_CONFLICT")
        latest = db.execute("SELECT id,status,profile,ended_at,metadata,claim_lock,claim_expires FROM task_runs "
                            "WHERE task_id=? ORDER BY id DESC LIMIT 1", (card,)).fetchone()
        if include_progress and not latest and status=="ready" and not current and not owner:
            return None
        if not latest or latest[2] != OWNER:
            raise RuntimeError("RECONCILE_EXISTING_CLAIM")
        rid, state, _, ended, metadata, run_owner, run_expires = latest
        events = [json.loads(row[0]) for row in db.execute(
            "SELECT body FROM task_comments WHERE task_id=? AND author=? ORDER BY id", (card, OWNER))]
        if include_progress and status == state == "running" and not ended:
            if (current != rid or owner != OWNER or run_owner != OWNER or not expires or
                    expires != run_expires or expires <= int(time.time())):
                raise RuntimeError("RECONCILE_EXISTING_CLAIM")
            active = [e for e in events if e.get("run_id")==rid and e.get("event")!="receipt"]
            if active and (active[0].get("event")!="claimed" or active[0].get("executor")!=OWNER or
                           any(e.get("task_id")!=c["task_id"] or e.get("native_id")!=card for e in active)):
                raise ValueError("UNVERIFIED_NATIVE_PROGRESS")
            # A handoff or blocked comment may precede the actual board commit.
            # Neither can be treated as final until the matching run has ended.
            visible = [e for e in active if e.get("event") not in ("handoff","blocked")]
            return dict(kind="native_progress", task_id=c["task_id"], native_id=card, run_id=rid,
                        executor=OWNER, contract_sha256=digest(body), brain_source=creator,
                        status="PENDING", closed=False, evidence={"history":visible})
        if not ended:
            raise RuntimeError("RECONCILE_EXISTING_CLAIM")
        if state == status == "review":
            value = json.loads(metadata or "{}").get("receipt")
        elif state == "blocked" and status in ("blocked", "triage") and events and events[-1].get("event") == "receipt":
            value = events[-1].get("value")
        else:
            raise RuntimeError("RECONCILE_EXISTING_CLAIM")
    history = (value or {}).get("evidence", {}).get("history", [])
    persisted = [event for event in events if event.get("event") != "receipt"]
    if (not value or not persisted or history[:len(persisted)] != persisted or
            value.get("task_id") != c["task_id"] or value.get("native_id") != card or
            value.get("brain_source") != creator or value.get("contract_sha256") != digest(body) or
            value.get("run_id") != rid or value.get("lease_id") != f"{card}/{rid}" or
            value.get("executor_identity") != "hermes-internal" or value.get("worker_id") != OWNER or
            value.get("closed") is not False or value.get("brain_review") != "PENDING" or
            value.get("evidence_hash") != compute_evidence_hash(value) or
            value.get("status") not in ({"BLOCKED"} if state=="blocked" else {"PASS","FAIL","REVIEW"}) or
            history[-1].get("run_id") != rid or history[-1].get("to") != creator or
            history[-1].get("event") != ("blocked" if state=="blocked" else "handoff") or
            any(a.get("sha256")!=digest(a["content"]) for a in value["artifacts"])):
        raise ValueError("UNVERIFIED_STORED_RECEIPT")
    # Only a blocked triage card may retain a later diagnostic supplement.
    extra = history[len(persisted):]
    if extra and (status != "triage" or [e["event"] for e in extra] != ["supplement", "blocked"]
                  or any(e["run_id"] != rid or e["task_id"] != c["task_id"] for e in extra)):
        raise ValueError("UNVERIFIED_SUPPLEMENT")
    return value


def main():
    root = Path(os.environ["BH_ISOLATED_ROOT"]).resolve()
    if (root != Path(os.environ["HERMES_HOME"]).resolve() or
            not (root/".synthetic-only").is_file() or os.environ.get("OLLAMA_NO_CLOUD")!="1"):
        raise RuntimeError("ISOLATION_REQUIRED")
    if len(sys.argv) != 3:
        raise ValueError("EXPECTED_TASK_AND_OUTPUT")
    if sys.argv[1] in ("--read-receipt", "--observe"):
        c = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
        result = read_receipt(c,root,include_progress=sys.argv[1]=="--observe")
        if result is None:
            print("null")
            return
        # Preserve every nanosecond when the MCP consumer parses older integer timestamps.
        for entry in result["evidence"]["history"]:
            entry["at_ns"] = str(entry["at_ns"])
        print(packed(result))
        return
    if sys.argv[1].startswith("-") or sys.argv[2].startswith("-"):
        raise ValueError("INVALID_ARGUMENT")
    from hermes_cli import kanban_db as db
    c = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    from hermes_cli.kanban_db_connect import connect
    with closing(connect(root/"board.db")) as board:
        result = run(c,board)
    Path(sys.argv[2]).write_text(packed(result),encoding="utf-8")


if __name__=="__main__":
    main()
