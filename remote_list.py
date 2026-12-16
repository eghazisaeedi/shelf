# Runs on a remote host over SSH (Shelf sends it on stdin to `python3 -`).
# Prints one JSON object: the host's Claude sessions, which ones are running, and which ones
# Shelf keeps alive in its tmux server. Works with Python 3.6+. Keeps a cache next to it so
# repeated calls only read changed session files.
import json
import os
import re
import subprocess
import sys

HOME = os.path.expanduser("~")
# Over SSH the PATH is short (no login shell): on a Mac host that leaves out Homebrew, where tmux usually is.
os.environ["PATH"] = os.environ.get("PATH", "") + ":/opt/homebrew/bin:/usr/local/bin"
# Claude's configuration folder for the account (argument; default ~/.claude, see CLAUDE_CONFIG_DIR).
CONFIG = os.path.expanduser(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] else os.path.join(HOME, ".claude")
PROJECTS = os.path.join(CONFIG, "projects")
LIVE = os.path.join(CONFIG, "sessions")
CACHE_DIR = os.path.join(HOME, ".cache", "shelf")
# One index per configuration folder: each listing keeps only its own folder's files, so a shared index would
# drop the other account's entries and read all its files again every time.
if os.path.realpath(CONFIG) == os.path.realpath(os.path.join(HOME, ".claude")):
    CACHE = os.path.join(CACHE_DIR, "index.json")
else:
    import hashlib
    CACHE = os.path.join(CACHE_DIR, "index-%s.json" % hashlib.sha1(os.path.realpath(CONFIG).encode()).hexdigest()[:10])


def last_record(text, rtype, field):
    i = text.rfind('"type":"%s"' % rtype)
    if i < 0:
        return None
    start = text.rfind("\n", 0, i) + 1
    end = text.find("\n", i)
    try:
        return json.loads(text[start:end if end >= 0 else None]).get(field)
    except ValueError:
        return None


# A message from another Claude session (its SendMessage) is written in this session's transcript as a record whose text
# is <cross-session-message from="name [ref]" from-session="<its id>" from-name="name">…</cross-session-message>.
# The last few are kept, for the arrows in the Cockpit (see peerMsgs in main.js).
PEER = re.compile(r'<cross-session-message\b([^>]*)>\n?([\s\S]*?)\n?</cross-session-message>\s*$')
PEER_ATTR = re.compile(r'([a-z-]+)="([^"]*)"')


def _strings(v):
    if isinstance(v, str):
        yield v
    elif isinstance(v, dict):
        for x in v.values():
            yield from _strings(x)
    elif isinstance(v, list):
        for x in v:
            yield from _strings(x)


def peer_msgs(text, old=None):
    out = list(old or [])
    if "<cross-session-message" in text:
        for line in text.split("\n"):
            if "<cross-session-message" not in line:
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            for v in _strings(d):
                m = PEER.match(v.lstrip()) if v.lstrip().startswith("<cross-session-message") else None
                if not m:
                    continue
                a = dict(PEER_ATTR.findall(m.group(1)))
                p = {"s": a.get("from-session", ""), "n": a.get("from-name", ""), "f": a.get("from", ""),
                     "at": d.get("timestamp", ""), "t": m.group(2)[:300]}
                if not any(x["f"] == p["f"] and x["t"] == p["t"] for x in out[-10:]):
                    out.append(p)
    return out[-10:]


# Text a session typed into another's terminal (tmux send-keys) naming Shelf's tmux session of it (see typedMsgs in
# main.js).
TYPED = re.compile(r"\bshelf[x?()[\]|]{0,4}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b")  # (shelfx?-<id> too)


# What a command typed with send-keys (see typedText in main.js). A single-quoted word with apostrophes in it written
# '\'' or '"'"' is read whole.
SQ_WORD = r"""'[^']*'(?:(?:\\'|"'")'[^']*')*"""
SQ_APOS = re.compile(r"""'(?:\\'|"'")'""")
SEND_KEYS = re.compile(r"""send-keys(?:\s+(?:-l|-t\s+(?:"[^"]*"|""" + SQ_WORD + r"""|\S+)))*\s+("(?:[^"\\]|\\.)*"|""" + SQ_WORD + ")")


HEREDOC = re.compile(r"""<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)""")


def typed_text(cmd):
    found = [re.sub(r"\\(.)", r"\1", SQ_APOS.sub("'", m[1:-1])) if m[0] == '"' else SQ_APOS.sub("'", m)[1:-1]
             for m in SEND_KEYS.findall(cmd)]
    if found:  # (text made by a command, "$(cat file)": not known here, so nothing)
        return "".join(x for x in found if not x.startswith(("$(", "`")))
    q = sorted(re.findall(r'"([^"]{20,})"', SQ_APOS.sub("'", cmd)), key=len, reverse=True)
    return q[0] if q else ""


def typed_msgs(text, old=None):
    out = list(old or [])
    if "send-keys" in text:
        for line in text.split("\n"):
            if "send-keys" not in line or '"tool_use"' not in line:
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            content = (d.get("message") or {}).get("content")
            for b in content if isinstance(content, list) else []:
                cmd = (b.get("input") or {}).get("command") if isinstance(b, dict) and b.get("type") == "tool_use" else None
                cmd = HEREDOC.sub("", cmd) if isinstance(cmd, str) else cmd  # (a heredoc's text types nothing)
                if not isinstance(cmd, str) or "send-keys" not in cmd:
                    continue
                t = typed_text(cmd)
                for to in dict.fromkeys(TYPED.findall(cmd)):
                    out.append({"to": to, "at": d.get("timestamp", ""), "t": t[:300]})
    return out[-20:]


# Session-only scheduled jobs (CronCreate, not durable). Claude brings a session's back when it is resumed (found by
# reading Claude's code): one not deleted (CronDelete), recurring and made less than 7 days ago, or one time and not run
# yet. Each is found from its tool call (cron, prompt, when) and its result (its id). Same in main.js.
CRON_MAX_AGE = 7 * 24 * 3600 * 1000


def _ms(t):
    import calendar
    import time
    try:
        return calendar.timegm(time.strptime((t or "")[:19], "%Y-%m-%dT%H:%M:%S")) * 1000
    except ValueError:
        return 0


def cron_jobs(text, old=None):
    old = old or {}
    jobs, calls = dict(old.get("jobs") or {}), dict(old.get("calls") or {})
    if '"name":"CronCreate"' in text or '"toolUseResult":{"id"' in text or '"humanSchedule"' in text:
        for line in text.split("\n"):
            if '"name":"CronCreate"' in line:
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                content = (d.get("message") or {}).get("content")
                for b in content if isinstance(content, list) else []:
                    i = b.get("input") if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") == "CronCreate" else None
                    if isinstance(i, dict) and isinstance(i.get("cron"), str) and isinstance(i.get("prompt"), str):
                        calls[b.get("id")] = {"cron": i["cron"], "prompt": i["prompt"][:1000], "at": _ms(d.get("timestamp"))}
            elif '"toolUseResult"' in line and ('"humanSchedule"' in line or '"toolUseResult":{"id"' in line):
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                r = d.get("toolUseResult")
                if not isinstance(r, dict) or not r.get("id"):
                    continue
                if "humanSchedule" in r:
                    content = (d.get("message") or {}).get("content")
                    tid = next((b.get("tool_use_id") for b in content if isinstance(b, dict) and b.get("tool_use_id")), None) \
                        if isinstance(content, list) else None
                    c = calls.pop(tid, None)
                    if c and r.get("durable") is not True:
                        j = {"cron": c["cron"], "prompt": c["prompt"], "createdAt": c["at"], "recurring": r.get("recurring") is not False}
                        if not j["recurring"]:
                            try:
                                j["next"] = float(r.get("nextFireAt") or c["at"])
                            except (TypeError, ValueError):
                                j["next"] = c["at"]
                        jobs[str(r["id"])] = j
                elif len(r) == 1:  # CronDelete
                    jobs.pop(str(r["id"]), None)
    return {"jobs": jobs, "calls": dict(list(calls.items())[-10:])}  # (a call with no result yet, or denied: the last few)


def live_jobs(c):
    """Its session-only jobs that its Claude still has, or brings back when resumed (see cron_jobs)."""
    import time
    now = time.time() * 1000
    return [dict(j, id=k) for k, j in ((c or {}).get("jobs") or {}).items()
            if (now - j.get("createdAt", 0) < CRON_MAX_AGE if j.get("recurring") else j.get("next", 0) >= now)]


def peer_senders(peers):
    """The writer's session of each message, from Claude's file for its process (see peerSenders in main.js)."""
    for p in peers or []:
        m = None if p.get("s") else re.search(r"cc-socks/(\d+)\.sock", p.get("f", ""))
        if not m:
            continue
        try:
            with open(os.path.join(CONFIG, "sessions", m.group(1) + ".json")) as f:
                d = json.load(f)
        except (OSError, ValueError):
            continue
        started = d.get("startedAt") or 0
        try:
            import calendar
            import time
            at = calendar.timegm(time.strptime(p.get("at", "")[:19], "%Y-%m-%dT%H:%M:%S")) * 1000
        except ValueError:
            at = None
        if d.get("sessionId") and not (at is not None and started > at):
            p["s"] = d["sessionId"]


def read_lines(path, start):
    """Text of the file from byte `start` up to its last whole line, and the byte offset after that."""
    with open(path, "rb") as f:
        f.seek(start)
        data = f.read()
    end = data.rfind(b"\n") + 1
    return data[:end].decode("utf-8", "replace"), start + end


def read_session(text):
    # (cmd1: read with a command's words as its first message; one without that and no first message is read again)
    info = {"cwd": None, "entrypoint": None, "first": None, "first_uuid": None, "cmd1": True}
    for line in text.split("\n"):
        if not line:
            continue
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if info["cwd"] is None and d.get("cwd"):
            info["cwd"] = d["cwd"]
            info["entrypoint"] = d.get("entrypoint")
        if d.get("type") == "user" and not d.get("isMeta"):
            c = (d.get("message") or {}).get("content")
            if isinstance(c, list):
                c = next((b.get("text") for b in c if isinstance(b, dict) and b.get("type") == "text"), None)
            if isinstance(c, str):
                c = unpasted(c)  # (a paste: without the tags around it)
            # A command with words after it ("/goal <what>"): as typed (see sessionInfo in main.js). Not a bare one.
            if isinstance(c, str) and c.startswith("<"):
                n = re.search(r"<command-name>([^<]*)</command-name>", c)
                a = re.search(r"<command-args>([\s\S]*?)</command-args>", c)
                if n and a and a.group(1).strip():
                    c = n.group(1).strip() + " " + a.group(1).strip()
            if isinstance(c, str) and c and not cc_note(c):
                info["first"] = c[:300]
                info["first_uuid"] = d.get("uuid")
                break
    info["custom"] = last_record(text, "custom-title", "customTitle")
    info["ai"] = last_record(text, "ai-title", "aiTitle")
    info["continued"] = '"type":"continued-in"' in text
    info["last_cwd"] = last_cwd(text)
    info["peers"] = peer_msgs(text)
    info["typed"] = typed_msgs(text)
    info["cron"] = cron_jobs(text)
    return info


def update_session(info, text):
    """Info of a session file after `text` was added to it."""
    info = dict(info)
    for rtype, field, name in (("custom-title", "customTitle", "custom"), ("ai-title", "aiTitle", "ai")):
        v = last_record(text, rtype, field)
        if v:
            info[name] = v
    info["continued"] = info["continued"] or '"type":"continued-in"' in text
    info["last_cwd"] = last_cwd(text) or info["last_cwd"]
    info["peers"] = peer_msgs(text, info.get("peers"))
    info["typed"] = typed_msgs(text, info.get("typed"))
    info["cron"] = cron_jobs(text, info.get("cron"))
    return info


def moved_ids():
    """Sessions copied here from Shelf: id -> folder picked for them ("" if not recorded)."""
    out = {}
    try:
        with open(os.path.join(CACHE_DIR, "moved.txt")) as f:
            for line in f:
                sid, _, cwd = line.rstrip("\n").partition("\t")
                if sid:
                    out[sid] = cwd
    except (OSError, ValueError):  # (ValueError: a folder name that is not ASCII, in Python 3.6 with no UTF-8 locale)
        pass
    return out


def project_dir_name(folder):
    """Claude's project folder name for a folder: every character other than letters, digits and "-" becomes "-"."""
    return re.sub(r"[^A-Za-z0-9-]", "-", folder)


DECODED = {}


def folder_of_project_dir(name):
    """The existing folder whose project folder name is `name` (names are lossy, so each part is matched
    against the folders that exist), or None."""
    if name in DECODED:
        return DECODED[name]

    def walk(folder, rest, depth):
        if not rest:
            return folder
        if depth > 40:
            return None
        try:
            entries = os.listdir(folder)
        except OSError:
            return None
        for e in entries:
            token = "-" + project_dir_name(e)
            if not rest.startswith(token) or (len(rest) > len(token) and rest[len(token)] != "-"):
                continue
            full = os.path.join(folder, e)
            if not os.path.isdir(full):
                continue
            found = walk(full, rest[len(token):], depth + 1)
            if found:
                return found
        return None

    DECODED[name] = walk("/", name, 0)
    return DECODED[name]


def session_folder(project_dir, candidates):
    """The first candidate folder that matches the project folder; else the folder worked out from its name;
    else (a folder that no longer exists, or a name Claude shortened) the first candidate, as before."""
    for c in candidates:
        if c and project_dir_name(c) == project_dir:
            return c
    return folder_of_project_dir(project_dir) or next((c for c in candidates if c), None)


_dirs = {}
def is_dir(d):  # once per folder per listing
    if d not in _dirs:
        try:
            _dirs[d] = os.path.isdir(d)
        except ValueError:  # a name that is not ASCII, in Python 3.6 with no UTF-8 locale: as bytes
            _dirs[d] = os.path.isdir(d.encode("utf-8", "surrogateescape"))
    return _dirs[d]


def last_cwd(text):
    """Folder of the newest record in session text (where it last ran)."""
    i = text.rfind('"cwd":"')
    if i < 0:
        return None
    try:
        return json.loads(text[i + 6:text.index('"', i + 7) + 1])
    except ValueError:
        return None


def list_sessions():
    moved = moved_ids()
    try:
        with open(CACHE) as f:
            cache = json.load(f)
    except (OSError, ValueError):
        cache = {}
    files = []
    if os.path.isdir(PROJECTS):
        for d in ls(PROJECTS):
            full = os.path.join(PROJECTS, d)
            if not os.path.isdir(full):
                continue
            for n in ls(full):
                if n.endswith(".jsonl"):
                    p = os.path.join(full, n)
                    try:
                        st = os.stat(p)
                    except OSError:
                        continue
                    files.append((st.st_mtime, st.st_size, p, st.st_ino))
    files.sort(reverse=True)
    new_cache, out, seen = {}, [], set()
    for mtime, size, p, ino in files:
        key = "%s:%s" % (mtime, size)
        hit = cache.get(p)
        try:
            # (One read by an older Shelf, without "peers", is read again in full once: messages before it count.)
            stale = not hit or (not hit["info"].get("first") and "cmd1" not in hit["info"])  # (hidden as empty by an older Shelf)
            if hit and not stale and hit.get("key") == key and "typed" in hit["info"] and "cron" in hit["info"]:
                info, end = hit["info"], hit.get("end", 0)
            elif hit and not stale and hit.get("key") == key and "typed" in hit["info"] and hit.get("end"):
                # (Read by an older Shelf, without its session-only jobs: only those are read, once.)
                text, end = read_lines(p, 0)  # (the file is as it was then: same mtime and size)
                info = dict(hit["info"], cron=cron_jobs(text))
            elif (hit and hit.get("ino") == ino and "last_cwd" in hit["info"] and "typed" in hit["info"] and "cron" in hit["info"]
                  and hit["info"]["cwd"]
                  and hit["info"]["first"] and size >= hit.get("end", size + 1)):
                # Files only grow and can be tens of MB: read only the lines added since the last call.
                text, end = read_lines(p, hit["end"])
                info = update_session(hit["info"], text)
            else:
                text, end = read_lines(p, 0)
                info = read_session(text)
        except OSError:
            continue  # removed since the folder was read
        new_cache[p] = {"key": key, "ino": ino, "end": end, "info": info}
        # Skip empty, continued, and resumed copies, and keep only sessions started with the
        # `claude` command (servers often also hold many sessions that programs or bots started).
        sid = os.path.basename(p)[:-6]
        # (One with no message yet is listed as "empty": main.js keeps it only when Shelf has a name for it, as a
        # session that /clear started does: see session-cleared there.)
        if not info["cwd"] or info["continued"]:
            continue
        peer_senders(info.get("peers"))
        if info["entrypoint"] not in ("cli", None) and sid not in moved:  # moved = copied from Shelf
            continue
        # One entry per session: the newest copy (a session can have copies in two project folders, and a resumed
        # copy repeats the original's first message under a new ID).
        if (info["first_uuid"] and info["first_uuid"] in seen) or sid in seen:
            continue
        if info["first_uuid"]:
            seen.add(info["first_uuid"])
        seen.add(sid)
        cwd = info["cwd"]
        if sid in moved:  # copied from a Mac: its first records still hold the Mac folder
            cwd = moved[sid] or info.get("last_cwd") or cwd
        # Where `claude --resume` looks: the folder named by the project folder that holds the file (see
        # session_folder); a transcript moved to another project folder by hand no longer matches what it recorded.
        cwd = session_folder(os.path.basename(os.path.dirname(p)), [moved.get(sid), cwd, info["cwd"]])
        if cwd and (cwd + "/").startswith(os.path.join(CACHE_DIR, "quick") + "/"):  # an older Shelf's chats: not listed
            continue
        # Its folder is gone: it cannot be opened (Claude finds it only there), so not listed. Shelf's own folders
        # (chats) are made when one starts.
        if cwd and not (cwd + "/").startswith(CACHE_DIR + "/") and not is_dir(cwd):
            continue
        out.append({
            "id": sid,
            "cwd": cwd,
            "title": " ".join((info["custom"] or info["ai"] or info["first"] or "").split()),
            "empty": not (info["first"] or info["custom"] or info["ai"]),  # (named: by /rename, or by Claude)
            "custom": info["custom"] or "",  # Claude's own name (/rename): see shelfName in main.js
            "ai": bool(info["ai"]),  # Claude titled it itself: see syncNames in renderer.js
            "mtime": mtime * 1000,
            "size": size,  # the transcript's size: how long the conversation is (see homeDots in renderer.js)
            "peers": info.get("peers") or [],  # messages from other sessions (see peer_msgs)
            "typed": info.get("typed") or [],  # text it typed into others (see typed_msgs)
        })
        jobs = live_jobs(info.get("cron"))
        if jobs:
            out[-1]["jobs"] = jobs  # its session-only scheduled jobs (see cron_jobs)
    try:
        os.makedirs(CACHE_DIR, exist_ok=True)
        tmp = "%s.%d.tmp" % (CACHE, os.getpid())  # two windows can list the same host at once
        with open(tmp, "w") as f:
            json.dump(new_cache, f)
        os.replace(tmp, CACHE)
    except OSError:
        pass
    return out


# Background work of a running Claude, from its own files (see activity() in main.js for the records).
ACTIVITY_CACHE = os.path.join(CACHE_DIR, "activity.json")
try:
    with open(ACTIVITY_CACHE) as _f:
        ACTIVITY_STATE = json.load(_f)
except (OSError, ValueError):
    ACTIVITY_STATE = {}
FOREVER = 1e18
# As unpasted and ccNote in main.js: a message without the tags Claude Code wraps a paste in, and whether text is one
# of Claude Code's own notes (one of its tags first), not something you wrote.
def unpasted(c):
    return re.sub(r"</?pasted_content[^>]*>", "", c).strip()


CC_NOTE = re.compile(r"^<[a-z]+(?:[-_][a-z]+)+[\s>/]", re.I)


def cc_note(t):
    return bool(CC_NOTE.match(t))


DONE_STATUS = re.compile(r"<task-id>([^<]+)</task-id>.*?<status>(completed|failed|stopped|killed|cancelled|error|timeout)</status>")


def scan_activity(line, c):
    import calendar
    import time
    m = re.search(r'"timestamp":"([^"]+)"', line)
    try:
        ts = calendar.timegm(time.strptime(m.group(1)[:19], "%Y-%m-%dT%H:%M:%S")) * 1000  # UTC
    except (AttributeError, ValueError):
        return
    # Session-only scheduled jobs: from the whole transcript (--resume brings them back without a new CronCreate),
    # as in main.js.
    if '"toolUseResult"' in line and ('"humanSchedule"' in line or '"toolUseResult":{"id"' in line):
        try:
            r = json.loads(line).get("toolUseResult")
            if isinstance(r, dict) and r.get("id") and "humanSchedule" in r:
                if not r.get("durable"):
                    c["cron"][r["id"]] = ts + CRON_MAX_AGE if r.get("recurring") is not False else float(r.get("nextFireAt") or ts)
            elif isinstance(r, dict) and r.get("id") and len(r) == 1:  # CronDelete
                c["cron"].pop(r["id"], None)
        except (ValueError, TypeError):
            pass
    if ts < c["started_at"]:
        return
    if '"type":"assistant"' in line:
        c["last_reply"] = max(c.get("last_reply", 0), ts)  # when Claude last wrote
    # What was typed into it last (see typedIn in main.js): the last 5, at most 300 characters each.
    if '"type":"user"' in line and '"isMeta":true' not in line and '"tool_result"' not in line:
        try:
            t = (json.loads(line).get("message") or {}).get("content")
            if isinstance(t, list):
                t = next((b.get("text") for b in t if isinstance(b, dict) and b.get("type") == "text"), None)
            if isinstance(t, str) and t.strip() and not t.startswith("<"):
                c["typed_in"] = (c.get("typed_in", []) + [{"at": ts, "t": t[:300]}])[-5:]
        except (ValueError, AttributeError):
            pass
    if '"goal_status"' in line:  # a /goal is active until met, cleared or judged impossible (see main.js)
        try:
            a = json.loads(line).get("attachment") or {}
            c["goal"] = not a.get("met") and not a.get("impossible") and not a.get("failed")
        except ValueError:
            pass
    if "Goal cleared" in line:
        c["goal"] = False
    if "<task-notification>" in line:
        for tid, status in DONE_STATUS.findall(line):
            c["tasks"].pop(tid, None)
            # (a background agent's end, for the Cockpit: see subagents_of)
            c.setdefault("agent_end", {})[tid] = {"st": "done" if status == "completed" else "failed", "at": ts}
    # Tool calls answered: a sub-agent run in the foreground ends with its call's answer (see subagents_of).
    # The last 500 are kept (the cache is on disk); an older one's agent has not been written to for long.
    if '"tool_result"' in line:
        done = c.setdefault("tool_done", {})
        for tid in re.findall(r'"tool_use_id":"([^"]+)"', line):
            done[tid] = ts
        if len(done) > 600:
            c["tool_done"] = dict(sorted(done.items(), key=lambda x: x[1])[-500:])
    if '"toolUseResult"' not in line:
        return
    try:
        r = json.loads(line).get("toolUseResult")
    except ValueError:
        return
    if not isinstance(r, dict):
        return
    if r.get("backgroundTaskId"):
        c["tasks"][r["backgroundTaskId"]] = FOREVER
    elif r.get("isAsync") and r.get("agentId"):
        c["tasks"][r["agentId"]] = FOREVER
    elif r.get("taskId") and "timeoutMs" in r:
        c["tasks"][r["taskId"]] = FOREVER if r.get("persistent") else ts + float(r["timeoutMs"] or 0)
    elif r.get("task_id") and "stopped" in str(r.get("message", "")).lower():
        c["tasks"].pop(r["task_id"], None)
    elif r.get("id") and "humanSchedule" in r:
        if not r.get("durable"):
            c["cron"][r["id"]] = ts + CRON_MAX_AGE if r.get("recurring") is not False else float(r.get("nextFireAt") or ts)
    elif r.get("id") and len(r) == 1:  # CronDelete
        c["cron"].pop(r["id"], None)


def activity(sid, started_at, cwd):
    """(cron jobs, running background tasks) of this running Claude."""
    import glob
    import time
    now = time.time() * 1000
    durable = set()
    # The project's .claude folder, and the configuration folder (~/.claude for the default account).
    for jobs in {os.path.join(cwd or HOME, ".claude", "scheduled_tasks.json"), os.path.join(CONFIG, "scheduled_tasks.json")}:
        try:
            with open(jobs) as f:
                for t in json.load(f).get("tasks", []):
                    if t.get("createdBySessionId") == sid and now - float(t.get("createdAt") or now) < CRON_MAX_AGE:
                        durable.add(t.get("id"))
        except (OSError, ValueError, AttributeError):
            pass
    files = sorted(glob.glob(os.path.join(PROJECTS, "*", sid + ".jsonl")), key=os.path.getmtime)
    if not files:
        return len(durable), 0, 0, False, [], []
    path = files[-1]  # the newest copy: a moved session can have an older copy in another folder
    c = ACTIVITY_STATE.get(path)
    size = os.path.getsize(path)
    # (v: how it was read; 2: jobs from the whole transcript, see scan_activity; 3: and sub-agents' ends. An older
    # one is read again.)
    if not c or c.get("started_at") != started_at or size < c.get("offset", 0) or "last_reply" not in c or c.get("v") != 3:
        c = {"started_at": started_at, "offset": 0, "cron": {}, "tasks": {}, "last_reply": 0, "v": 3,
             "agent_end": {}, "tool_done": {}}
    if size > c["offset"]:
        with open(path, "rb") as f:
            f.seek(c["offset"])
            data = f.read(size - c["offset"])
        end = data.rfind(b"\n")
        if end >= 0:
            for line in data[:end].decode("utf-8", "replace").split("\n"):
                scan_activity(line, c)
            c["offset"] += end + 1
    ACTIVITY_STATE[path] = c
    cron = {j for j, until in c["cron"].items() if until > now} | durable
    return (len(cron), sum(1 for until in c["tasks"].values() if until > now), c.get("last_reply", 0), bool(c.get("goal")),
            c.get("typed_in", []), subagents_of(path, c))


def subagents_of(path, c):
    """This Claude's sub-agents, for the Cockpit, as subagentsOf in main.js: Claude keeps each in <its transcript's
    folder>/subagents/agent-<id>.jsonl, with agent-<id>.meta.json. Running: a background one until its
    <task-notification> comes, one in the foreground until its call is answered (and written to in the last 10
    minutes). Then "done" for a minute, or "failed" for 5."""
    import time
    d = path[:-len(".jsonl")] + "/subagents"
    now, out = time.time() * 1000, []
    for n in ls(d):
        if not re.match(r"^agent-[\w-]+\.meta\.json$", n):
            continue
        aid, jf = n[6:-10], os.path.join(d, n[:-10] + ".jsonl")
        try:
            st = os.stat(jf)
            with open(os.path.join(d, n)) as f:
                meta = json.load(f)
        except (OSError, ValueError):
            continue
        mtime = st.st_mtime * 1000
        if not isinstance(meta, dict) or now - mtime > 24 * 3600e3:
            continue
        bg = meta.get("requestShape") == "background"
        ans = meta.get("toolUseId") and c.get("tool_done", {}).get(meta.get("toolUseId"))
        end = c.get("agent_end", {}).get(aid) or ({"st": "done", "at": ans} if not bg and ans else None)
        end_at = 0
        if end:
            state, end_at = end["st"], end.get("at") or mtime
        elif (aid in c["tasks"]) if bg else now - mtime < 10 * 60e3:
            state = "running"
        else:
            continue
        if state != "running" and now - end_at > (60e3 if state == "done" else 5 * 60e3):
            continue
        out.append({"id": aid, "type": str(meta.get("agentType") or "agent"), "desc": str(meta.get("description") or "")[:200],
                    "bg": bg, "st": state, "at": (getattr(st, "st_birthtime", 0) or st.st_ctime) * 1000, "endAt": end_at,
                    "last": last_step(jf, st.st_size) if state == "running" else "",
                    "model": str(meta.get("pickedEffortModel") or "")})
    return sorted(out, key=lambda a: a["at"])


def last_step(jf, size):
    """What a sub-agent did last: its last tool call, "Bash · grep …" (from the last 32 KB of its file)."""
    try:
        with open(jf, "rb") as f:
            f.seek(max(0, size - 32768))
            lines = f.read(min(size, 32768)).decode("utf-8", "replace").split("\n")
    except OSError:
        return ""
    for line in reversed(lines):
        if '"tool_use"' not in line:
            continue
        try:
            content = (json.loads(line).get("message") or {}).get("content") or []
            b = next((x for x in reversed(content) if isinstance(x, dict) and x.get("type") == "tool_use"), None)
        except (ValueError, AttributeError, TypeError):
            continue
        if not b or b.get("name") == "SubagentHandback":
            continue
        inp = b.get("input") if isinstance(b.get("input"), dict) else {}
        what = next((inp[k] for k in ("command", "description", "file_path", "pattern", "query", "url") if inp.get(k)), "")
        return str(b.get("name")) + (" · " + re.sub(r"\s+", " ", str(what))[:100] if what else "")
    return ""


def ls(d):
    """A folder's names; none when it can't be read (gone meanwhile, say), as readDir in main.js."""
    try:
        return os.listdir(d)
    except OSError:
        return []


def live_sessions():
    out = {}
    if not os.path.isdir(LIVE):
        return out
    for n in ls(LIVE):
        if not n.endswith(".json"):
            continue
        # (Read, then the process looked for, apart: a file that cannot be read is skipped, not taken for one whose
        # process belongs to another user. As bytes, decoded as UTF-8: Python 3.6 reads text as ASCII with no UTF-8 locale.)
        try:
            with open(os.path.join(LIVE, n), "rb") as f:
                d = json.loads(f.read().decode("utf-8"))
            pid = int(d["pid"])
        except (OSError, ValueError, KeyError, TypeError):
            continue
        try:
            os.kill(pid, 0)
        except PermissionError:
            pass  # the process exists but belongs to another user
        except OSError:
            continue
        if d.get("sessionId"):
            try:
                cron, tasks, last_reply, goal, typed_in, agents = activity(d["sessionId"], d.get("startedAt") or 0, d.get("cwd"))
            except Exception:  # (as main.js: an odd record loses this session's activity, not the host's list)
                cron, tasks, last_reply, goal, typed_in, agents = 0, 0, 0, False, [], []
            out[d["sessionId"]] = {"pid": d.get("pid"), "status": d.get("status"), "waitingFor": d.get("waitingFor"),
                                   "cron": cron, "tasks": tasks, "lastReply": last_reply, "typedIn": typed_in, "goal": goal,
                                   "agents": agents}
    mark_cleared(out)
    return out


def mark_cleared(out):
    """/clear starts a new session in the same Claude, which still runs in the tmux session named for the old one:
    "was" is that old one. Only the Claude that the tmux session started counts (the pane's process is above it, with
    no other Claude between them); a Claude started from inside it (a hook, a script) does not. Skipped when the new one has its own tmux session."""
    panes = {}
    try:
        for line in subprocess.check_output(
                [os.environ.get("SHELF_TMUX") or "tmux", "-L", "shelf", "list-panes", "-a", "-F", "#{pane_pid} #{session_name}"],
                stderr=subprocess.DEVNULL, timeout=5).decode().splitlines():
            pid, _, name = line.partition(" ")
            for p in ("shelf-", "shelfx-"):
                if name.startswith(p):
                    panes[pid] = name[len(p):]
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return
    pids = set(str(v["pid"]) for v in out.values() if v.get("pid"))
    if not panes or not pids:
        return
    parent = {}
    try:
        ps = subprocess.run(["ps", "-A", "-o", "pid=,ppid="], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5)
        for line in ps.stdout.decode().splitlines():
            f = line.split()
            if len(f) == 2:
                parent[f[0]] = f[1]
    except (OSError, subprocess.TimeoutExpired):
        return
    named = set(panes.values())
    for sid, v in out.items():
        # Up from Claude to the pane's process (claude can be a wrapper script that starts the real one); another
        # Claude on the way means this one was started from inside a session.
        p, was = str(v.get("pid")), None
        for n in range(12):
            if not p or p == "1":
                break
            if p in panes:  # (Claude itself, when tmux runs it directly)
                was = panes[p]
                break
            if n > 0 and p in pids:
                break
            p = parent.get(p)
        if was and was != sid and sid not in named:
            v["was"] = was


TMUX_KNOWN = True  # False when tmux did not answer clearly (Shelf then changes no keep setting from this list)


def tmux_sessions():
    global TMUX_KNOWN
    try:
        p = subprocess.run(
            [os.environ.get("SHELF_TMUX") or "tmux", "-L", "shelf", "list-sessions", "-F", "#{session_name}"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10  # SHELF_TMUX: see REMOTE_PATH in main.js
        )
    except OSError:
        return []  # no tmux here
    except subprocess.TimeoutExpired:
        TMUX_KNOWN = False
        return []
    if p.returncode == 0:
        return p.stdout.decode().split()
    if not re.search(r"no server running|error connecting|No such file", p.stderr.decode(errors="replace"), re.I):
        TMUX_KNOWN = False
    return []


def kept_sessions():
    return [n[6:] for n in tmux_sessions() if n.startswith("shelf-")]


def temp_sessions():
    """Sessions in Shelf's tmux here without keep alive ("shelfx-<id>"): open in a Shelf, which a second Shelf joins."""
    return [n[7:] for n in tmux_sessions() if n.startswith("shelfx-")]


def attached_sessions():
    """Sessions in Shelf's tmux here that a terminal shows now (a Shelf has it open): not asked by another Shelf's Cockpit."""
    try:
        p = subprocess.run(
            [os.environ.get("SHELF_TMUX") or "tmux", "-L", "shelf", "list-sessions", "-F", "#{session_name} #{session_attached}"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    out = []
    for line in p.stdout.decode().splitlines() if p.returncode == 0 else []:
        name, _, n = line.partition(" ")
        if n.strip() not in ("", "0") and name.startswith(("shelf-", "shelfx-")):
            out.append(name.split("-", 1)[1])
    return out


SHOWN_FOR = 45  # seconds: as in main.js


def shown_sessions():
    """Sessions in Shelf's tmux here that a Shelf shows on a screen now (a window, or a phone): their @shelf_shown, set
    every 15 s by that Shelf (see markShown in main.js), is fresh. Not asked by any Shelf's Cockpit."""
    import time
    try:
        p = subprocess.run(
            [os.environ.get("SHELF_TMUX") or "tmux", "-L", "shelf", "list-sessions", "-F", "#{session_name} #{@shelf_shown}"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    out, now = [], time.time()
    for line in p.stdout.decode().splitlines() if p.returncode == 0 else []:
        name, _, v = line.partition(" ")
        if name.startswith(("shelf-", "shelfx-")) and v.strip().isdigit() and now - int(v.strip()) < SHOWN_FOR:
            out.append(name.split("-", 1)[1])
    return out


def tmux_path():
    # The tmux that reaches Shelf's server here (SHELF_TMUX: see REMOTE_PATH in main.js), as a full path, for the
    # Cockpit's directions to agents (the one on the PATH can be another version, which fails against that server).
    import shutil
    t = os.environ.get("SHELF_TMUX") or "tmux"
    return t if os.path.isabs(t) else (shutil.which(t) or "")


def has_tmux():
    # (The tmux REMOTE_PATH found, which can be in ~/.local/bin or ~/bin, not on the PATH of an ssh command.)
    t = tmux_path()
    return bool(t) and os.access(t, os.X_OK)


LIVE_NOW, KEPT_NOW = live_sessions(), kept_sessions()
try:
    _tmp = "%s.%d.tmp" % (ACTIVITY_CACHE, os.getpid())
    with open(_tmp, "w") as _f:
        json.dump({p: v for p, v in ACTIVITY_STATE.items() if os.path.exists(p)}, _f)
    os.replace(_tmp, ACTIVITY_CACHE)
except OSError:
    pass
def durable_jobs(folders):
    """Claude's durable scheduled jobs in these folders' .claude/scheduled_tasks.json (as durable_jobs in main.js)."""
    out = []
    for d in sorted(set(f for f in folders if f)):
        f = os.path.join(d, ".claude", "scheduled_tasks.json")
        try:
            with open(f) as fh:
                tasks = json.load(fh).get("tasks") or []
        except (OSError, ValueError, AttributeError):
            continue
        for t in tasks:
            if isinstance(t, dict) and t.get("id") and t.get("cron"):
                out.append({"id": str(t["id"]), "cron": str(t["cron"]), "prompt": str(t.get("prompt") or "")[:1000],
                            "recurring": bool(t.get("recurring")), "createdAt": t.get("createdAt") or 0,
                            "session": t.get("createdBySessionId") or "", "project": t.get("createdInProject") or d, "file": f})
    return out


def seen_marks():
    """Replies seen, shared by every Shelf that shows this machine's sessions (see shareSeen in main.js): session id ->
    when Claude last wrote, as seen."""
    try:
        with open(os.path.join(HOME, ".cache", "shelf", "seen.json"), "rb") as f:
            d = json.loads(f.read().decode("utf-8"))
        return {k: v for k, v in d.items() if isinstance(v, (int, float))} if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


import getpass
SESSIONS_NOW = list_sessions()
print(json.dumps({"home": HOME, "user": getpass.getuser(), "sessions": SESSIONS_NOW, "live": LIVE_NOW, "kept": KEPT_NOW,
                  "jobs": durable_jobs([HOME] + [s.get("cwd") for s in SESSIONS_NOW]),
                  "temp": temp_sessions(), "attached": attached_sessions(), "shown": shown_sessions(),
                  "tmux": has_tmux(), "tmuxPath": tmux_path(), "keptKnown": TMUX_KNOWN, "seen": seen_marks()}))
