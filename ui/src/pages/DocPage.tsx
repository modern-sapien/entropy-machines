import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { ExportButton } from "../components/ExportButton";
import { MarkdownContent } from "../components/MarkdownContent";

// ============================================================================
// DocPage — full document renderer with multi-page nav, response boxes,
// reply threads, autosave to API, nav marks, and scrollspy.
//
// Route: /docs/:slug and /prds/:slug (see App.tsx). Rendered inside Layout,
// which provides a TopNav. Page-level navigation uses a fixed left sidebar
// that coexists with the top nav.
// ============================================================================

// ---- API types -------------------------------------------------------------

interface DocCounts {
  total: number;
  answered: number;
}

interface Doc {
  id: string;
  title: string;
  short_name: string;
  type: string;
  status: string;
  foot: string | null;
  version: number;
  counts: DocCounts;
}

interface Page {
  id: string;
  doc_id: string;
  position: number;
  nav_group: string | null;
  nav_title: string;
  heading: string;
  subtitle: string | null;
  content: string;
  content_format?: "html" | "markdown";
}

interface Reply {
  id: number;
  response_id: number;
  author: string;
  content: string;
  created_at: string;
}

interface Response {
  id: number;
  doc_id: string;
  page_id: string | null;
  resp_key: string;
  label: string | null;
  discuss: string | null;
  value: string;
  updated_at: string | null;
  replies: Reply[];
}

interface DocPayload {
  doc: Doc;
  pages: Page[];
  responses: Response[];
}

// ---- types for sidebar page nav -------------------------------------------

interface PageNavItem {
  id: string;
  navTitle: string;
  answered?: number;
  total?: number;
}

interface PageNavGroup {
  label?: string;
  items: PageNavItem[];
}

// ---- issue-agree checkboxes on issue pages ----------------------------------

function useIssueAgree(
  sectionRef: React.RefObject<HTMLElement | null>,
  docId: string,
  heading: string,
  contentHtml: string,
) {
  const isIssuePage =
    /issues/i.test(heading) ||
    /<h1[^>]*>[^<]*issues/i.test(contentHtml.slice(0, 500));

  useEffect(() => {
    if (!isIssuePage || !sectionRef.current) return;
    const section = sectionRef.current;
    const tables = section.querySelectorAll("table");
    if (!tables.length) return;

    const KEY = `issue-agree-${docId}`;
    function loadState(): Record<string, boolean> {
      try {
        return JSON.parse(localStorage.getItem(KEY) || "{}") || {};
      } catch {
        return {};
      }
    }
    function saveState(s: Record<string, boolean>) {
      try {
        localStorage.setItem(KEY, JSON.stringify(s));
      } catch {}
    }
    function issueId(tr: Element): string | null {
      const td = tr.querySelector("td");
      if (!td) return null;
      const s = td.querySelector("strong");
      return s?.textContent?.trim() || null;
    }

    const state = loadState();

    tables.forEach((table) => {
      if (table.querySelector(".issue-agree-th")) return;
      const thead = table.querySelector("thead");
      if (thead) {
        const headerRow = thead.querySelector("tr");
        if (headerRow) {
          const th = document.createElement("th");
          th.className = "issue-agree-th";
          th.textContent = "OK";
          headerRow.insertBefore(th, headerRow.firstChild);
        }
      }
      const tbody = table.querySelector("tbody");
      if (!tbody) return;
      const rows = tbody.querySelectorAll("tr:not(.row-note)");
      rows.forEach((tr) => {
        const id = issueId(tr);
        if (!id) return;
        const td = document.createElement("td");
        td.className = "issue-agree-td";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.title = `Accept ${id}`;
        if (state[id]) cb.checked = true;
        cb.addEventListener("change", () => {
          const s = loadState();
          if (cb.checked) s[id] = true;
          else delete s[id];
          saveState(s);
        });
        td.appendChild(cb);
        tr.insertBefore(td, tr.firstChild);
      });
    });

    return () => {
      tables.forEach((table) => {
        table.querySelectorAll(".issue-agree-th").forEach((el) => el.remove());
        table.querySelectorAll(".issue-agree-td").forEach((el) => el.remove());
      });
    };
  }, [sectionRef, docId, isIssuePage, heading, contentHtml]);
}

// ---- autogrow hook (same as KitchenSinkPage) --------------------------------

function useAutoGrow(value: string, skip: boolean) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (skip) return;
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value, skip]);
  return ref;
}

// ---- navmark badge for sidebar items --------------------------------------

function navMark(item: PageNavItem) {
  if (!item.total) return null;
  const done = item.answered === item.total;
  return (
    <span className={`navmark ${done ? "done" : "todo"}`}>{done ? "✓" : `${item.answered ?? 0}/${item.total}`}</span>
  );
}

// ---- todo banner (sticky bar above content, unanswered sections) ---------

function TodoBanner({ groups, onSelect }: { groups: PageNavGroup[]; onSelect: (id: string) => void }) {
  const unanswered = groups
    .flatMap((g) => g.items)
    .filter((it) => (it.total ?? 0) > 0 && it.answered !== it.total);
  if (unanswered.length === 0) return null;
  const totalNeeded = unanswered.reduce(
    (sum, it) => sum + ((it.total ?? 0) - (it.answered ?? 0)),
    0,
  );

  function handleChipClick(pageId: string) {
    onSelect(pageId);
    // After scrolling, focus the first empty textarea in the section
    requestAnimationFrame(() => {
      const section = document.getElementById(pageId);
      if (!section) return;
      const textareas = section.querySelectorAll<HTMLTextAreaElement>("textarea");
      for (const ta of textareas) {
        if (!ta.value.trim()) {
          ta.focus();
          return;
        }
      }
    });
  }

  return (
    <div className="todo-banner">
      <strong>{totalNeeded} {totalNeeded === 1 ? "answer" : "answers"} needed</strong>
      <span className="todo-chips">
        {unanswered.map((it) => (
          <button
            key={it.id}
            type="button"
            className="todo-chip"
            onClick={() => handleChipClick(it.id)}
          >
            {it.navTitle} ({(it.answered ?? 0)}/{it.total})
          </button>
        ))}
      </span>
    </div>
  );
}

// ---- sections summary line ------------------------------------------------

function sectionsSummary(groups: PageNavGroup[]) {
  const scored = groups.flatMap((g) => g.items).filter((it) => (it.total ?? 0) > 0);
  if (scored.length === 0) return null;
  const done = scored.filter((it) => it.answered === it.total).length;
  return (
    <div className="doc-sidebar-summary">
      {done === scored.length ? (
        <span className="all-done">{"✓"} all {scored.length} sections answered</span>
      ) : (
        `Answered ${done}/${scored.length} sections`
      )}
    </div>
  );
}

// ---- ResponseBox ------------------------------------------------------------

interface ResponseBoxProps {
  respKey: string;
  label: string | null;
  discuss: string | null;
  value: string;
  onChange: (value: string) => void;
  locked?: boolean;
  onReply?: () => void;
  onEdit?: () => void;
  onClear?: () => void;
}

function ResponseBox({ respKey, label, discuss, value, onChange, locked, onReply, onEdit, onClear }: ResponseBoxProps) {
  const ref = useAutoGrow(value, false);
  const filled = value.trim().length > 0;
  const className = ["response", filled && "filled"].filter(Boolean).join(" ");
  const showActions = onReply || (locked && onEdit) || (filled && onClear);

  return (
    <div className={className} data-resp={respKey}>
      {showActions && (
        <div className="response-actions">
          {onReply && <button type="button" title="Reply" onClick={onReply}>↩</button>}
          {locked && onEdit && <button type="button" title="Edit" onClick={onEdit}>✏</button>}
          {filled && onClear && <button type="button" title="Clear" onClick={onClear}>✕</button>}
        </div>
      )}
      {label && <label>{label}</label>}
      {discuss && (
        <div className="discuss" dangerouslySetInnerHTML={{ __html: discuss }} />
      )}
      <textarea
        ref={ref}
        value={value}
        readOnly={locked}
        placeholder="Type your answer..."
        onChange={(ev) => !locked && onChange(ev.target.value)}
      />
    </div>
  );
}

// ---- Review block (agent reply) ---------------------------------------------

function Review({ reply }: { reply: Reply }) {
  return (
    <aside className="review" data-review={reply.id}>
      <span className="who">
        {reply.author} &middot; <time>{reply.created_at}</time>
      </span>
      {reply.content.split("\n").filter(Boolean).map((para, i) => (
        <p key={i}>{para}</p>
      ))}
    </aside>
  );
}

// ---- Reply thread with collapse --------------------------------------------

function snippetFor(resp: Response) {
  const text = resp.value.trim() || resp.discuss || "";
  return text.length > 80 ? `${text.slice(0, 80)}...` : text || "(empty)";
}

function ReplyThread({
  responses,
  values,
  onChange,
  unlocked,
  onReply,
  onEdit,
  onClear,
}: {
  responses: Response[];
  values: Record<string, string>;
  onChange: (key: string, value: string) => void;
  unlocked: Set<string>;
  onReply: (key: string) => void;
  onEdit: (key: string) => void;
  onClear: (key: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  // Same rule as KitchenSinkPage: 3+ rounds folds everything but newest 2.
  const cut = responses.length >= 3 ? responses.length - 2 : 0;
  const older = responses.slice(0, cut);
  const recent = responses.slice(cut);

  function renderRound(resp: Response) {
    const val = values[resp.resp_key] ?? resp.value;
    const hasReply = resp.replies.length > 0;
    const effectiveLocked = hasReply && !unlocked.has(resp.resp_key);
    return (
      <div key={resp.resp_key}>
        <ResponseBox
          respKey={resp.resp_key}
          label={resp.label}
          discuss={resp.discuss}
          value={val}
          onChange={(v) => onChange(resp.resp_key, v)}
          locked={effectiveLocked}
          onReply={() => onReply(resp.resp_key)}
          onEdit={hasReply ? () => onEdit(resp.resp_key) : undefined}
          onClear={() => onClear(resp.resp_key)}
        />
        {resp.replies.map((reply) => (
          <Review key={reply.id} reply={reply} />
        ))}
      </div>
    );
  }

  return (
    <div className="thread">
      {older.length > 0 && (
        <>
          <button
            type="button"
            className="__chain-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? "Collapse" : `Show ${older.length} earlier`}
          </button>
          {older.map((resp) =>
            expanded ? (
              renderRound(resp)
            ) : (
              <div key={resp.resp_key} className="response __chain-collapsed">
                <div className="__chain-summary">{snippetFor(resp)}</div>
              </div>
            ),
          )}
        </>
      )}
      {recent.map(renderRound)}
    </div>
  );
}

// ---- Page section (one page of the doc) ------------------------------------

function PageSection({
  page,
  responses,
  values,
  onChange,
  unlocked,
  onReply,
  onEdit,
  onClear,
}: {
  page: Page;
  responses: Response[];
  values: Record<string, string>;
  onChange: (key: string, value: string) => void;
  unlocked: Set<string>;
  onReply: (key: string) => void;
  onEdit: (key: string) => void;
  onClear: (key: string) => void;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  useIssueAgree(sectionRef, page.doc_id, page.heading, page.content);

  // Group responses that share the same base key prefix into threads.
  const groups = useMemo(() => {
    if (responses.length <= 1) {
      return responses.map((r) => [r]);
    }
    const hasThread = responses.some((r) => r.replies.length > 0) || responses.length > 1;
    if (hasThread) {
      return [responses];
    }
    return responses.map((r) => [r]);
  }, [responses]);

  const isMarkdown = page.content_format === "markdown";

  const sanitizedContent = useMemo(
    () => isMarkdown ? "" : page.content.replace(/<div\s[^>]*class="response"[^>]*>[\s\S]*?<\/textarea>\s*<\/div>/gi, ''),
    [page.content, isMarkdown]
  );
  const contentHasH1 = isMarkdown ? /^#\s/m.test(page.content) : /<h1[\s>]/i.test(page.content);
  return (
    <section className="page" id={page.id} ref={sectionRef}>
      {!contentHasH1 && page.heading && <h1>{page.heading}</h1>}
      {!contentHasH1 && page.subtitle && <p className="sub">{page.subtitle}</p>}
      {isMarkdown ? (
        <MarkdownContent content={page.content} />
      ) : (
        <div dangerouslySetInnerHTML={{ __html: sanitizedContent }} />
      )}
      {groups.map((group) =>
        group.length === 1 ? (
          <div key={group[0].resp_key}>
            <ResponseBox
              respKey={group[0].resp_key}
              label={group[0].label}
              discuss={group[0].discuss}
              value={values[group[0].resp_key] ?? group[0].value}
              onChange={(v) => onChange(group[0].resp_key, v)}
              locked={group[0].replies.length > 0 && !unlocked.has(group[0].resp_key)}
              onReply={() => onReply(group[0].resp_key)}
              onEdit={group[0].replies.length > 0 ? () => onEdit(group[0].resp_key) : undefined}
              onClear={() => onClear(group[0].resp_key)}
            />
            {group[0].replies.map((reply) => (
              <Review key={reply.id} reply={reply} />
            ))}
          </div>
        ) : (
          <ReplyThread
            key={group[0].resp_key}
            responses={group}
            values={values}
            onChange={onChange}
            unlocked={unlocked}
            onReply={onReply}
            onEdit={onEdit}
            onClear={onClear}
          />
        ),
      )}
    </section>
  );
}

// ---- DocPage (main export) -------------------------------------------------

export function DocPage() {
  const { slug } = useParams<{ slug: string }>();
  const [data, setData] = useState<DocPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Local edits keyed by resp_key
  const [values, setValues] = useState<Record<string, string>>({});
  // Track which keys are dirty (edited but not saved)
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<"idle" | "saved">("idle");

  // Current page for scrollspy
  const [currentPageId, setCurrentPageId] = useState<string>("");

  // Action-button state: manually unlocked response keys and refetch trigger
  const [unlocked, setUnlocked] = useState<Set<string>>(new Set());
  const [refreshKey, setRefreshKey] = useState(0);

  // Ready (owner accept) state
  const [readySubmitting, setReadySubmitting] = useState(false);
  const [readyDone, setReadyDone] = useState(false);

  // Track the last-known doc version for polling
  const knownVersion = useRef<number>(-1);

  // ---- fetch doc data ----
  useEffect(() => {
    if (!slug) return;
    setLoading(true);
    setError(null);
    fetch(`/api/docs/${encodeURIComponent(slug)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        return res.json();
      })
      .then((payload: DocPayload) => {
        setData(payload);
        // Initialize values from server data
        const init: Record<string, string> = {};
        for (const resp of payload.responses) {
          init[resp.resp_key] = resp.value;
        }
        setValues(init);
        setDirty(new Set());
        setSaveStatus("idle");
        setUnlocked(new Set());
        setLoading(false);
        // Set initial page
        if (payload.pages.length > 0) {
          setCurrentPageId(payload.pages[0].id);
        }
        // Sync known version from the doc payload
        if (typeof payload.doc.version === "number") {
          knownVersion.current = payload.doc.version;
        }
      })
      .catch((err) => {
        setError(err.message);
        setLoading(false);
      });
  }, [slug, refreshKey]);

  // ---- poll for version changes (live reload on API mutation) ----
  // Uses recursive setTimeout for exponential backoff (4s → 8s → 16s → 30s cap)
  // and pauses polling when the tab is hidden via the Visibility API.
  useEffect(() => {
    if (!slug) return;
    const BASE_DELAY = 4000;
    const MAX_DELAY = 30000;
    const versionUrl = `/api/docs/${encodeURIComponent(slug)}/version`;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let delay = BASE_DELAY;

    function poll() {
      timer = null;
      fetch(versionUrl)
        .then((res) => (res.ok ? res.json() : null))
        .then((body) => {
          if (!body || typeof body.version !== "number") {
            schedule();
            return;
          }
          if (knownVersion.current < 0) {
            // First poll — just record the version
            knownVersion.current = body.version;
            schedule();
            return;
          }
          if (body.version > knownVersion.current) {
            // Version changed — reset backoff to base delay
            delay = BASE_DELAY;
            if (dirty.size > 0) {
              // Don't auto-refresh while user has unsaved edits
              console.log("[live-reload] new version available but skipping — unsaved changes");
              schedule();
              return;
            }
            knownVersion.current = body.version;
            setRefreshKey((k) => k + 1);
            schedule();
          } else {
            // No change — exponential backoff
            delay = Math.min(delay * 2, MAX_DELAY);
            schedule();
          }
        })
        .catch(() => {
          // Polling failure is non-fatal — retry at current delay
          schedule();
        });
    }

    function schedule() {
      if (active && !document.hidden) {
        timer = setTimeout(poll, delay);
      }
    }

    function handleVisibility() {
      if (document.hidden) {
        // Tab hidden — pause polling
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      } else {
        // Tab visible — poll immediately to catch up
        if (active && timer === null) poll();
      }
    }

    document.addEventListener("visibilitychange", handleVisibility);
    schedule();

    return () => {
      active = false;
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [slug, dirty]);

  // ---- scrollspy ----
  useEffect(() => {
    if (!data) return;
    const ids = data.pages.map((p) => p.id);
    const els = ids
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => !!el);
    if (els.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting);
        if (visible.length === 0) return;
        const top = visible.reduce((a, b) =>
          a.boundingClientRect.top < b.boundingClientRect.top ? a : b,
        );
        setCurrentPageId(top.target.id);
      },
      { rootMargin: "-10% 0px -70% 0px", threshold: 0 },
    );
    els.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [data]);

  // ---- build sidebar page nav data ----
  const selectSection = useCallback((id: string) => {
    setCurrentPageId(id);
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const navGroups = useMemo<PageNavGroup[]>(() => {
    if (!data) return [];
    // Group pages by nav_group
    const groupMap = new Map<string, Page[]>();
    const groupOrder: string[] = [];
    for (const page of data.pages) {
      const key = page.nav_group ?? "";
      if (!groupMap.has(key)) {
        groupMap.set(key, []);
        groupOrder.push(key);
      }
      groupMap.get(key)!.push(page);
    }

    // Build response lookup by page_id
    const respByPage = new Map<string, Response[]>();
    for (const resp of data.responses) {
      const pid = resp.page_id ?? "";
      if (!respByPage.has(pid)) respByPage.set(pid, []);
      respByPage.get(pid)!.push(resp);
    }

    return groupOrder.map((groupLabel) => {
      const pages = groupMap.get(groupLabel)!;
      return {
        label: groupLabel || undefined,
        items: pages.map((page) => {
          const pageResps = respByPage.get(page.id) ?? [];
          const total = pageResps.length;
          const answered = pageResps.filter((r) => {
            const val = values[r.resp_key] ?? r.value;
            return val.trim().length > 0;
          }).length;
          return {
            id: page.id,
            navTitle: page.nav_title,
            total: total > 0 ? total : undefined,
            answered: total > 0 ? answered : undefined,
          };
        }),
      };
    });
  }, [data, values]);

  // ---- response editing ----
  function handleChange(key: string, value: string) {
    setValues((prev) => ({ ...prev, [key]: value }));
    setDirty((prev) => new Set(prev).add(key));
    setSaveStatus("idle");
  }

  // ---- action buttons ----

  async function handleReply(key: string) {
    if (!slug) return;
    const content = values[key] ?? "";
    if (!content.trim()) return;
    try {
      const res = await fetch(
        `/api/docs/${encodeURIComponent(slug)}/responses/${encodeURIComponent(key)}/reply`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ author: "owner", content }),
        },
      );
      if (!res.ok) throw new Error(`Reply failed: ${res.status}`);
      setRefreshKey((k) => k + 1);
    } catch (err) {
      console.error("Reply error:", err);
    }
  }

  function handleUnlock(key: string) {
    setUnlocked((prev) => new Set(prev).add(key));
  }

  async function handleClear(key: string) {
    if (!slug) return;
    setValues((prev) => ({ ...prev, [key]: "" }));
    setDirty((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    try {
      await fetch(
        `/api/docs/${encodeURIComponent(slug)}/responses/${encodeURIComponent(key)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ value: "" }),
        },
      );
    } catch (err) {
      console.error("Clear error:", err);
    }
  }

  // ---- save to API ----
  async function handleSave() {
    if (!slug || dirty.size === 0) return;
    setSaving(true);
    const keys = Array.from(dirty);
    try {
      for (const key of keys) {
        const res = await fetch(
          `/api/docs/${encodeURIComponent(slug)}/responses/${encodeURIComponent(key)}`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ value: values[key] ?? "" }),
          },
        );
        if (!res.ok) throw new Error(`Save failed for ${key}: ${res.status}`);
        const saved = await res.json();
        if (typeof saved.doc_version === "number") {
          knownVersion.current = Math.max(knownVersion.current, saved.doc_version);
        }
      }
      setDirty(new Set());
      setSaveStatus("saved");
    } catch (err) {
      // On error, leave dirty set intact so user can retry
      console.error("Save error:", err);
    } finally {
      setSaving(false);
    }
  }

  // ---- ready (owner accept) ----
  const readyLabel = useMemo(() => {
    if (!data) return "Mark as reviewed";
    switch (data.doc.type) {
      case "prd": return "PRD ready to build";
      case "report": return "Sprint closed — delivery accepted";
      default: return "Mark as reviewed";
    }
  }, [data]);

  const allAnswered = data
    ? data.doc.counts.total > 0 && data.doc.counts.answered === data.doc.counts.total
    : false;

  async function handleReady() {
    if (!slug || readySubmitting || readyDone) return;
    const msg = data?.doc.type === "prd"
      ? "Mark this PRD as ready to build? This signals the doc is accepted."
      : data?.doc.type === "report"
        ? "Close this sprint and accept delivery? This cannot be undone easily."
        : "Mark this document as reviewed and accepted?";
    if (!window.confirm(msg)) return;
    setReadySubmitting(true);
    try {
      const res = await fetch(
        `/api/docs/${encodeURIComponent(slug)}/ready`,
        { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      if (!res.ok) throw new Error(`Ready failed: ${res.status}`);
      setReadyDone(true);
      setRefreshKey((k) => k + 1);
    } catch (err) {
      console.error("Ready error:", err);
    } finally {
      setReadySubmitting(false);
    }
  }

  // ---- render ----

  if (loading) {
    return (
      <section className="page">
        <h1>Loading...</h1>
      </section>
    );
  }

  if (error || !data) {
    return (
      <section className="page">
        <div className="dash-error">
          <h2>Failed to load document</h2>
          <p>{error ?? "Unknown error"}</p>
        </div>
      </section>
    );
  }

  // Build response lookup by page_id
  const respByPage = new Map<string, Response[]>();
  for (const resp of data.responses) {
    const pid = resp.page_id ?? "";
    if (!respByPage.has(pid)) respByPage.set(pid, []);
    respByPage.get(pid)!.push(resp);
  }

  const hasDirty = dirty.size > 0;

  return (
    <>
      {/* Left sidebar for within-document page navigation */}
      {data.pages.length > 1 && (
        <nav className="doc-sidebar">
          <div className="doc-sidebar-brand">
            {data.doc.short_name || data.doc.title}
          </div>
          {navGroups.map((group, gi) => (
            <div key={group.label ?? gi} className="doc-sidebar-group">
              {group.label && <span className="doc-sidebar-label">{group.label}</span>}
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`doc-sidebar-item${item.id === currentPageId ? " cur" : ""}`}
                  onClick={() => selectSection(item.id)}
                >
                  {item.navTitle}
                  {navMark(item)}
                </button>
              ))}
            </div>
          ))}
          {sectionsSummary(navGroups)}
        </nav>
      )}

      <header className="doc-header">
        <h1>{data.doc.short_name} — {data.doc.title}</h1>
      </header>

      <TodoBanner groups={navGroups} onSelect={selectSection} />

      {data.pages.map((page) => (
        <PageSection
          key={page.id}
          page={page}
          responses={respByPage.get(page.id) ?? []}
          values={values}
          onChange={handleChange}
          unlocked={unlocked}
          onReply={handleReply}
          onEdit={handleUnlock}
          onClear={handleClear}
        />
      ))}
      <div className="savebar">
        {data.doc.foot && (
          <span className="stat">{data.doc.foot}</span>
        )}
        <span className={`stat ${hasDirty ? "unsaved" : saving ? "unsaved" : saveStatus === "saved" ? "saved" : ""}`}>
          {saving
            ? "Saving..."
            : hasDirty
              ? "Unsaved changes..."
              : saveStatus === "saved"
                ? "Saved"
                : `${data.doc.counts.answered}/${data.doc.counts.total} answered`}
        </span>
        <ExportButton title={data.doc.title} />
        <button type="button" onClick={handleSave} disabled={!hasDirty && !saving}>
          Save
        </button>
        {allAnswered && (
          <button
            type="button"
            className={readyDone ? "ready-done" : ""}
            onClick={handleReady}
            disabled={readySubmitting || readyDone}
          >
            {readyDone ? "Accepted" : readySubmitting ? "Submitting..." : readyLabel}
          </button>
        )}
      </div>
    </>
  );
}
