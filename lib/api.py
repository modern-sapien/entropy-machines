"""lib/api.py — /api/* REST endpoints backing the React SPA (ui/).

Reads and writes .entropy-machines/entropy-machines.db per lib/schema.sql.
See entropy-machines-docs/PRD-006-react-migration.html page p4 ("Agent
API") for the endpoint table this implements:

    GET  /api/docs
    POST /api/docs
    GET  /api/docs/:id
    PUT  /api/docs/:id
    PUT  /api/docs/:id/content
    PUT  /api/docs/:id/ready
    GET  /api/docs/:id/responses
    GET  /api/docs/:id/responses/:key
    PUT  /api/docs/:id/responses/:key
    POST /api/docs/:id/responses/:key/reply
    GET  /api/issues
    POST /api/issues
    GET  /api/issues/:id
    PATCH /api/issues/:id
    GET  /api/issues/:id/events
    POST /api/issues/:id/events
    GET  /api/settings/:key
    PUT  /api/settings/:key

(/api/events, the phase-2 SSE stream on the same PRD page, is out of scope
here — nothing below serves it.)

Wired into bin/serve: dispatch() is the single entry point. bin/serve's
HTTP handler calls it for any path starting with "/api/" and sends back
whatever (status, obj) it returns as JSON — this module knows nothing
about HTTP, sockets or headers, only about the DB and the URL shape.

DB CONNECTION PER CALL. This is a low-traffic local dev server (see
bin/serve's own docstring) — a connection pool would be solving a load
problem this process does not have. Opening/closing per call also means a
request on one ThreadingHTTPServer thread can never leave a transaction
open that blocks a request on another.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
from datetime import datetime, timezone
from urllib.parse import unquote

DB_RELATIVE_PATH = os.path.join(".entropy-machines", "entropy-machines.db")


def db_path(root: str) -> str:
    return os.path.join(root, DB_RELATIVE_PATH)


def connect(root: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path(root))
    conn.execute("PRAGMA foreign_keys = ON")
    conn.row_factory = sqlite3.Row
    return conn


def now() -> str:
    """Same shape as lib/notes.py's timestamps: UTC, second precision, Z
    suffix — one clock format across the harness, not a second one here."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def row_to_dict(row: sqlite3.Row) -> dict:
    return {k: row[k] for k in row.keys()}


class ApiError(Exception):
    """Raised by a handler below to short-circuit dispatch() with a specific
    HTTP status — the alternative is every handler returning (status, obj)
    itself and every caller re-checking which shape it got back."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------------------------------------------------------------------------
# docs
# ---------------------------------------------------------------------------

def _doc_counts(conn, doc_id):
    row = conn.execute(
        "SELECT COUNT(*) AS total, "
        "SUM(CASE WHEN TRIM(COALESCE(value,'')) != '' THEN 1 ELSE 0 END) AS answered "
        "FROM responses WHERE doc_id = ?",
        (doc_id,),
    ).fetchone()
    return {"total": row["total"] or 0, "answered": row["answered"] or 0}


def _require_doc(conn, doc_id):
    if conn.execute("SELECT 1 FROM docs WHERE id = ?", (doc_id,)).fetchone() is None:
        raise ApiError(404, "no such doc: %r" % doc_id)


def list_docs(conn, args, query, body):
    docs = [row_to_dict(r) for r in conn.execute("SELECT * FROM docs ORDER BY id")]
    for d in docs:
        d["counts"] = _doc_counts(conn, d["id"])
    return docs


def get_doc(conn, args, query, body):
    (doc_id,) = args
    row = conn.execute("SELECT * FROM docs WHERE id = ?", (doc_id,)).fetchone()
    if row is None:
        raise ApiError(404, "no such doc: %r" % doc_id)
    doc = row_to_dict(row)
    doc["counts"] = _doc_counts(conn, doc_id)
    pages = [row_to_dict(r) for r in conn.execute(
        "SELECT * FROM pages WHERE doc_id = ? ORDER BY position", (doc_id,))]
    return {"doc": doc, "pages": pages, "responses": _responses_for_doc(conn, doc_id)}


def _replies_for_response(conn, response_id):
    return [row_to_dict(r) for r in conn.execute(
        "SELECT * FROM replies WHERE response_id = ? ORDER BY id", (response_id,))]


def _responses_for_doc(conn, doc_id):
    out = []
    for r in conn.execute("SELECT * FROM responses WHERE doc_id = ? ORDER BY id", (doc_id,)):
        resp = row_to_dict(r)
        resp["replies"] = _replies_for_response(conn, resp["id"])
        out.append(resp)
    return out


def list_responses(conn, args, query, body):
    (doc_id,) = args
    _require_doc(conn, doc_id)
    return _responses_for_doc(conn, doc_id)


def _get_response_row(conn, doc_id, key):
    row = conn.execute(
        "SELECT * FROM responses WHERE doc_id = ? AND resp_key = ?", (doc_id, key)
    ).fetchone()
    if row is None:
        raise ApiError(404, "no such response: %s/%s" % (doc_id, key))
    return row


def get_response(conn, args, query, body):
    doc_id, key = args
    row = _get_response_row(conn, doc_id, key)
    resp = row_to_dict(row)
    resp["replies"] = _replies_for_response(conn, resp["id"])
    return resp


def update_response(conn, args, query, body):
    doc_id, key = args
    if not isinstance(body, dict) or "value" not in body:
        raise ApiError(400, 'expected a JSON body: {"value": "..."}')
    value = body["value"]
    if not isinstance(value, str):
        raise ApiError(400, '"value" must be a string')
    row = _get_response_row(conn, doc_id, key)
    conn.execute(
        "UPDATE responses SET value = ?, updated_at = ? WHERE id = ?",
        (value, now(), row["id"]),
    )
    conn.execute("UPDATE docs SET version = version + 1 WHERE id = ?", (doc_id,))
    conn.commit()
    new_version = conn.execute("SELECT version FROM docs WHERE id = ?", (doc_id,)).fetchone()["version"]
    result = get_response(conn, (doc_id, key), query, body)
    result["doc_version"] = new_version
    return result


def create_doc(conn, args, query, body):
    if not isinstance(body, dict) or not body.get("id") or not body.get("title") or not body.get("type"):
        raise ApiError(400, 'expected a JSON body: {"id": "...", "title": "...", "type": "prd"|"report"|"doc", ...}')
    if not isinstance(body.get("pages"), list):
        raise ApiError(400, '"pages" must be an array')
    doc_id = body["id"]
    if conn.execute("SELECT 1 FROM docs WHERE id = ?", (doc_id,)).fetchone():
        raise ApiError(409, "doc already exists: %r" % doc_id)
    ts = now()
    conn.execute(
        "INSERT INTO docs (id, title, short_name, type, status, foot, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (
            doc_id,
            body["title"],
            body.get("short_name", ""),
            body["type"],
            body.get("status", "open"),
            body.get("foot"),
            ts,
            ts,
        ),
    )
    for page in body["pages"]:
        if not isinstance(page, dict) or not page.get("id") or not page.get("content"):
            raise ApiError(400, 'each page must have at least "id" and "content"')
        content_format = page.get("content_format", "html")
        if content_format not in ("html", "markdown"):
            raise ApiError(400, 'content_format must be "html" or "markdown"')
        conn.execute(
            "INSERT INTO pages (id, doc_id, position, nav_group, nav_title, heading, subtitle, content, content_format) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                page["id"],
                doc_id,
                page.get("position", 0),
                page.get("nav_group"),
                page.get("nav_title", page.get("heading", "")),
                page.get("heading", ""),
                page.get("subtitle"),
                page["content"],
                content_format,
            ),
        )
    for resp in body.get("responses", []):
        if not isinstance(resp, dict) or not resp.get("resp_key"):
            raise ApiError(400, 'each response must have at least "resp_key"')
        conn.execute(
            "INSERT INTO responses (doc_id, page_id, resp_key, label, discuss, value, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                doc_id,
                resp.get("page_id"),
                resp["resp_key"],
                resp.get("label"),
                resp.get("discuss"),
                resp.get("value", ""),
                ts,
            ),
        )
    conn.commit()
    return get_doc(conn, (doc_id,), query, body)


def update_doc(conn, args, query, body):
    (doc_id,) = args
    if not isinstance(body, dict):
        raise ApiError(400, "expected a JSON object body")
    _require_doc(conn, doc_id)
    fields, values = [], []
    for key in ("title", "short_name", "status", "foot"):
        if key in body:
            fields.append(key)
            values.append(body[key])
    if not fields:
        raise ApiError(400, "no recognized fields in body — one of title, short_name, status, foot")
    fields.append("updated_at")
    values.append(now())
    values.append(doc_id)
    conn.execute(
        "UPDATE docs SET %s WHERE id = ?" % ", ".join("%s = ?" % f for f in fields),
        values,
    )
    conn.commit()
    return get_doc(conn, (doc_id,), query, body)


# Pattern that matches response box divs — the agent must not write these.
_RESPONSE_BOX_RE = re.compile(
    r'<div\b[^>]*\bclass\s*=\s*["\'][^"\']*\bresponse\b[^"\']*["\'][^>]*\bdata-resp\b',
    re.IGNORECASE,
)


def update_doc_content(conn, args, query, body):
    """Update the HTML content of one or more pages (data-informational
    sections) within a doc.  Rejects writes that contain response-box markup.

    Body: {"sections": {"p0": "<h2>...</h2><p>...</p>", ...}}
    """
    (doc_id,) = args
    if not isinstance(body, dict):
        raise ApiError(400, "expected a JSON object body")
    _require_doc(conn, doc_id)
    sections = body.get("sections")
    if not isinstance(sections, dict) or not sections:
        raise ApiError(400, '"sections" must be a non-empty object mapping page id to HTML content')
    # Accept an optional content_format override for each section, or a
    # top-level content_format that applies to all sections in this call.
    default_format = body.get("content_format")
    if default_format is not None and default_format not in ("html", "markdown"):
        raise ApiError(400, 'content_format must be "html" or "markdown"')

    ts = now()
    for page_id, content in sections.items():
        if not isinstance(content, str):
            raise ApiError(400, 'section %r: content must be a string' % page_id)
        row = conn.execute(
            "SELECT content_format FROM pages WHERE doc_id = ? AND id = ?", (doc_id, page_id)
        ).fetchone()
        if row is None:
            raise ApiError(404, 'no such page %r in doc %r' % (page_id, doc_id))
        # Determine the effective content_format for this page update
        effective_format = default_format or row["content_format"]
        # Only check for response-box markup in HTML content — markdown can't
        # contain response-box HTML divs.
        if effective_format != "markdown" and _RESPONSE_BOX_RE.search(content):
            raise ApiError(400,
                'section %r: content must not contain response boxes '
                '(data-resp divs) — use the response API instead' % page_id)
        if default_format is not None:
            conn.execute(
                "UPDATE pages SET content = ?, content_format = ? WHERE doc_id = ? AND id = ?",
                (content, default_format, doc_id, page_id),
            )
        else:
            conn.execute(
                "UPDATE pages SET content = ? WHERE doc_id = ? AND id = ?",
                (content, doc_id, page_id),
            )
    conn.execute("UPDATE docs SET version = version + 1, updated_at = ? WHERE id = ?", (ts, doc_id))
    conn.commit()
    return get_doc(conn, (doc_id,), query, body)


def get_doc_version(conn, args, query, body):
    (doc_id,) = args
    row = conn.execute("SELECT version FROM docs WHERE id = ?", (doc_id,)).fetchone()
    if row is None:
        raise ApiError(404, "no such doc: %r" % doc_id)
    return {"version": row["version"]}


# ---------------------------------------------------------------------------
# ready (owner accept)
# ---------------------------------------------------------------------------

def _resolve_docs_dir(root):
    """Find the docs directory from config.json, defaulting to
    entropy-machines-docs under the project root."""
    config_path = os.path.join(root, "config.json")
    docs_rel = "entropy-machines-docs"
    if os.path.isfile(config_path):
        try:
            with open(config_path, encoding="utf-8") as f:
                cfg = json.load(f)
            docs_rel = cfg.get("docs", {}).get("dir", docs_rel)
        except (json.JSONDecodeError, OSError):
            pass
    if os.path.isabs(docs_rel):
        return docs_rel
    return os.path.join(root, docs_rel)


def set_doc_ready(conn, args, query, body):
    """PUT /api/docs/:id/ready — owner's accept button.

    Calls docstate.set_ready() with the manifest, which is the owner-click
    gated path. Also bumps the SQLite doc version so the live-reload poller
    in the SPA picks up the change.

    The project root comes from dispatch() (stored on the module before the
    call) because this handler needs the filesystem — the docs directory —
    not just the database.
    """
    (doc_id,) = args
    _require_doc(conn, doc_id)

    root = _dispatch_root
    if root is None:
        raise ApiError(500, "ready endpoint requires a project root")

    import sys
    lib_dir = os.path.dirname(os.path.abspath(__file__))
    if lib_dir not in sys.path:
        sys.path.insert(0, lib_dir)

    import docstate

    docs_dir = _resolve_docs_dir(root)
    docstate.init(docs_dir)
    m = docstate.load()

    if not m or "docs" not in m:
        raise ApiError(404, "no manifest.json found — docstate not available for this project")

    # Resolve the doc in the manifest
    did = docstate.resolve(m, doc_id)
    if did is None or did.startswith("AMBIGUOUS:"):
        raise ApiError(404, "doc %r not found in manifest" % doc_id)

    result = docstate.set_ready(m, did, True, docstate.OWNER_CLICK)

    # Bump the SQLite version so the SPA live-reload poller picks up the change
    conn.execute("UPDATE docs SET version = version + 1, updated_at = ? WHERE id = ?",
                 (now(), doc_id))
    conn.commit()

    row = conn.execute("SELECT * FROM docs WHERE id = ?", (doc_id,)).fetchone()
    doc = row_to_dict(row)
    doc["counts"] = _doc_counts(conn, doc_id)
    doc["ready"] = result
    return doc


def add_reply(conn, args, query, body):
    doc_id, key = args
    if not isinstance(body, dict) or not isinstance(body.get("content"), str) or not body["content"].strip():
        raise ApiError(400, 'expected a JSON body: {"content": "...", "author": "agent"|"owner"}')
    author = body.get("author", "agent")
    if not isinstance(author, str) or not author:
        raise ApiError(400, '"author" must be a non-empty string')
    row = _get_response_row(conn, doc_id, key)
    cur = conn.execute(
        "INSERT INTO replies (response_id, author, content, created_at) VALUES (?, ?, ?, ?)",
        (row["id"], author, body["content"], now()),
    )
    conn.execute("UPDATE docs SET version = version + 1 WHERE id = ?", (doc_id,))
    conn.commit()
    new_version = conn.execute("SELECT version FROM docs WHERE id = ?", (doc_id,)).fetchone()["version"]
    result = row_to_dict(conn.execute("SELECT * FROM replies WHERE id = ?", (cur.lastrowid,)).fetchone())
    result["doc_version"] = new_version
    return result


# ---------------------------------------------------------------------------
# issues
# ---------------------------------------------------------------------------

def _issue_out(row):
    d = row_to_dict(row)
    try:
        d["blocked_by"] = json.loads(d["blocked_by"]) if d["blocked_by"] else []
    except (TypeError, ValueError):
        d["blocked_by"] = []
    return d


_ISSUES_SELECT = (
    "SELECT issues.*, docs.type AS source_doc_type, docs.short_name AS source_doc_name "
    "FROM issues LEFT JOIN docs ON issues.source_doc = docs.id"
)


def list_issues(conn, args, query, body):
    status = (query.get("status") or [None])[0]
    if status:
        rows = conn.execute(_ISSUES_SELECT + " WHERE issues.status = ? ORDER BY issues.id", (status,))
    else:
        rows = conn.execute(_ISSUES_SELECT + " ORDER BY issues.id")
    return [_issue_out(r) for r in rows]


def get_issue(conn, args, query, body):
    (issue_id,) = args
    row = conn.execute(_ISSUES_SELECT + " WHERE issues.id = ?", (issue_id,)).fetchone()
    if row is None:
        raise ApiError(404, "no such issue: %r" % issue_id)
    return _issue_out(row)


def create_issue(conn, args, query, body):
    if not isinstance(body, dict) or not body.get("id") or not body.get("title"):
        raise ApiError(400, 'expected a JSON body: {"id": "...", "title": "...", "description": "..."}')
    description = body.get("description")
    if not isinstance(description, str) or not description.strip():
        raise ApiError(400, '"description" is required when creating an issue and must be a non-empty string')
    issue_id = body["id"]
    if conn.execute("SELECT 1 FROM issues WHERE id = ?", (issue_id,)).fetchone():
        raise ApiError(409, "issue already exists: %r" % issue_id)
    blocked_by = body.get("blocked_by", body.get("blockedBy", []))
    if not isinstance(blocked_by, list):
        raise ApiError(400, '"blocked_by" must be an array of issue ids')
    ts = now()
    conn.execute(
        "INSERT INTO issues (id, title, description, status, effort, source_doc, blocked_by, "
        "held_why, held_at, gate, gated_at, due_date, claimed_by, claimed_at, "
        "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            issue_id,
            body["title"],
            body.get("description"),
            body.get("status", "notstarted"),
            body.get("effort", "S"),
            body.get("source_doc"),
            json.dumps(blocked_by),
            body.get("held_why"),
            body.get("held_at"),
            body.get("gate"),
            body.get("gated_at"),
            body.get("due_date"),
            body.get("claimed_by"),
            body.get("claimed_at"),
            ts,
            ts,
        ),
    )
    conn.commit()
    return get_issue(conn, (issue_id,), query, body)


def update_issue(conn, args, query, body):
    (issue_id,) = args
    if not isinstance(body, dict):
        raise ApiError(400, "expected a JSON object body")
    get_issue(conn, (issue_id,), query, body)  # 404s if missing
    fields, values = [], []
    for key in ("title", "description", "status", "effort", "source_doc",
                "held_why", "held_at", "gate", "gated_at", "due_date", "claimed_by", "claimed_at"):
        if key in body:
            fields.append(key)
            values.append(body[key])
    if "blocked_by" in body or "blockedBy" in body:
        blocked_by = body.get("blocked_by", body.get("blockedBy"))
        if not isinstance(blocked_by, list):
            raise ApiError(400, '"blocked_by" must be an array of issue ids')
        fields.append("blocked_by")
        values.append(json.dumps(blocked_by))
    if not fields:
        raise ApiError(400, "no recognized fields in body — one of title, description, status, effort, "
                             "source_doc, blocked_by, held_why, held_at, gate, gated_at, due_date, "
                             "claimed_by, claimed_at")
    fields.append("updated_at")
    values.append(now())
    values.append(issue_id)
    conn.execute(
        "UPDATE issues SET %s WHERE id = ?" % ", ".join("%s = ?" % f for f in fields),
        values,
    )
    conn.commit()
    return get_issue(conn, (issue_id,), query, body)


def list_issue_events(conn, args, query, body):
    (issue_id,) = args
    get_issue(conn, (issue_id,), query, body)
    rows = conn.execute("SELECT * FROM issue_events WHERE issue_id = ? ORDER BY id", (issue_id,))
    return [row_to_dict(r) for r in rows]


def add_issue_event(conn, args, query, body):
    (issue_id,) = args
    get_issue(conn, (issue_id,), query, body)
    if not isinstance(body, dict) or not isinstance(body.get("content"), str) or not body["content"].strip():
        raise ApiError(400, 'expected a JSON body: {"content": "..."}')
    cur = conn.execute(
        "INSERT INTO issue_events (issue_id, type, author, content, created_at) VALUES (?, ?, ?, ?, ?)",
        (issue_id, body.get("type", "comment"), body.get("author"), body["content"], now()),
    )
    conn.commit()
    return row_to_dict(conn.execute("SELECT * FROM issue_events WHERE id = ?", (cur.lastrowid,)).fetchone())


# ---------------------------------------------------------------------------
# settings
# ---------------------------------------------------------------------------

def get_setting(conn, args, query, body):
    (key,) = args
    row = conn.execute("SELECT * FROM settings WHERE key = ?", (key,)).fetchone()
    if row is None:
        raise ApiError(404, "no such setting: %r" % key)
    return row_to_dict(row)


def put_setting(conn, args, query, body):
    (key,) = args
    if not isinstance(body, dict) or "value" not in body:
        raise ApiError(400, 'expected a JSON body: {"value": "..."}')
    value = body["value"]
    if value is not None and not isinstance(value, str):
        raise ApiError(400, '"value" must be a string or null')
    conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", (key, value))
    conn.commit()
    return {"key": key, "value": value}


# ---------------------------------------------------------------------------
# routing
# ---------------------------------------------------------------------------
# (method, path-regex, handler) — handler(conn, args, query, body), args is
# the tuple of unquoted path captures. Order does not matter for correctness
# (paths are disjoint enough not to collide) but follows the PRD table.

# Set by dispatch() before calling a handler, so handlers that need the
# project root (set_doc_ready) can read it without changing the call signature.
_dispatch_root = None

ROUTES = [
    ("GET", re.compile(r"^/api/docs$"), list_docs),
    ("POST", re.compile(r"^/api/docs$"), create_doc),
    ("GET", re.compile(r"^/api/docs/([^/]+)$"), get_doc),
    ("PUT", re.compile(r"^/api/docs/([^/]+)$"), update_doc),
    ("PUT", re.compile(r"^/api/docs/([^/]+)/content$"), update_doc_content),
    ("PUT", re.compile(r"^/api/docs/([^/]+)/ready$"), set_doc_ready),
    ("GET", re.compile(r"^/api/docs/([^/]+)/version$"), get_doc_version),
    ("GET", re.compile(r"^/api/docs/([^/]+)/responses$"), list_responses),
    ("GET", re.compile(r"^/api/docs/([^/]+)/responses/([^/]+)$"), get_response),
    ("PUT", re.compile(r"^/api/docs/([^/]+)/responses/([^/]+)$"), update_response),
    ("POST", re.compile(r"^/api/docs/([^/]+)/responses/([^/]+)/reply$"), add_reply),
    ("GET", re.compile(r"^/api/issues$"), list_issues),
    ("POST", re.compile(r"^/api/issues$"), create_issue),
    ("GET", re.compile(r"^/api/issues/([^/]+)$"), get_issue),
    ("PATCH", re.compile(r"^/api/issues/([^/]+)$"), update_issue),
    ("GET", re.compile(r"^/api/issues/([^/]+)/events$"), list_issue_events),
    ("POST", re.compile(r"^/api/issues/([^/]+)/events$"), add_issue_event),
    ("GET", re.compile(r"^/api/settings/([^/]+)$"), get_setting),
    ("PUT", re.compile(r"^/api/settings/([^/]+)$"), put_setting),
]


def dispatch(root: str, method: str, path: str, query: dict, body):
    """Route one /api/* request. Returns (status, obj) — obj is JSON-able.

    Caller (bin/serve) is expected to have already checked path.startswith
    ("/api/") before calling this; that check is what decides "is this
    request ours at all", so it stays in the HTTP layer, not here.
    """
    global _dispatch_root
    matched_path = False
    for m_method, rx, fn in ROUTES:
        mo = rx.match(path)
        if not mo:
            continue
        matched_path = True
        if m_method != method:
            continue
        db_file = db_path(root)
        if not os.path.isfile(db_file):
            return 503, {"error": "no database at %s — run bin/migrate-db first" % db_file}
        args = tuple(unquote(g) for g in mo.groups())
        _dispatch_root = root
        conn = connect(root)
        try:
            result = fn(conn, args, query, body)
            return (201 if method == "POST" else 200), result
        except ApiError as exc:
            return exc.status, {"error": exc.message}
        except sqlite3.IntegrityError as exc:
            return 400, {"error": "constraint violation: %s" % exc}
        except sqlite3.Error as exc:
            return 500, {"error": "database error: %s" % exc}
        finally:
            conn.close()
    if matched_path:
        return 405, {"error": "method not allowed"}
    return 404, {"error": "no such endpoint: %s %s" % (method, path)}
