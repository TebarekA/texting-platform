import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useRun, useToast } from "../ui";
import { formatPhone } from "../../shared/phone";
import type { NextText, TemplateCheck } from "../../shared/types";

type Answer = { next: NextText | null; blockers: string[] };

// A click that lands this soon after a new owner appears is the tail of a double click, not a decision to send.
const SETTLE_MS = 400;

// One owner at a time, one click per text: new first texts, or the single follow-up to owners who never replied.
// From the click until the next owner is on screen everything is locked: Send is grey and reads "Sending…", and a
// second click, Enter or Skip does nothing. The send's own answer carries the next owner, so there is one request
// per text.
// No-response follow-ups come divided by campaign: My Tasks holds the picked one (`pick`, `onPick`) and the
// campaigns that have follow-ups due (`due`).
export function ClickThrough({
  kind,
  pick,
  onPick,
  due,
  onChanged,
  onClose,
}: {
  kind: "first_text" | "no_response_followup";
  pick?: number | null;
  onPick?: (campaignId: number) => void;
  due?: { id: number; name: string; due: number }[];
  onChanged?: () => void;
  onClose?: () => void;
}) {
  const run = useRun();
  const toast = useToast();
  const [next, setNext] = useState<NextText | null>(null);
  const [blockers, setBlockers] = useState<string[]>([]);
  const [campaigns, setCampaigns] = useState<{ id: number; name: string; pending: number; templateIds: number[] }[]>([]);
  const [own, setOwn] = useState<number | null>(null);
  const campaignId = pick !== undefined ? pick : own;
  const setCampaignId = (id: number) => (onPick ? onPick(id) : setOwn(id));
  const names = useRef(new Map<number, string>());
  const [text, setText] = useState("");
  const [check, setCheck] = useState<TemplateCheck | null>(null);
  const [busy, setBusy] = useState<"send" | "skip" | "template" | null>(null);
  const [loaded, setLoaded] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  // The lock is a ref, not state: two clicks in the same instant both see it, before the screen has redrawn.
  const lock = useRef(false);
  const shownAt = useRef(0);
  const checkNo = useRef(0);

  const show = (r: Answer) => {
    checkNo.current += 1; // a wording check still on its way belongs to the previous owner
    shownAt.current = Date.now();
    setNext(r.next);
    setBlockers(r.blockers);
    setText(r.next?.text ?? "");
    setCheck(r.next?.check ?? null);
    setTimeout(() => box.current?.focus(), 0);
  };

  const ask = useCallback(
    (templateId?: number | null): Promise<Answer> => (kind === "first_text" ? api.nextFirst(campaignId, templateId) : api.nextFollowup(campaignId)),
    [kind, campaignId],
  );

  const load = useCallback(
    async (templateId?: number | null) => {
      const r = await run(() => ask(templateId));
      setLoaded(true);
      if (r) show(r);
    },
    [ask],
  );

  useEffect(() => {
    if (kind === "first_text") api.myCampaigns().then(setCampaigns).catch(() => {});
  }, [kind]);

  useEffect(() => {
    load();
  }, [load]);

  // Things that change on their own: the pace limit and the sending hours (a blocker on screen), and a list that
  // was empty getting owners. With an owner ready to send there is nothing to wait for, so nothing is asked.
  const waiting = loaded && (!next || blockers.length > 0);
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(
      async () => {
        if (lock.current) return;
        try {
          const r = await ask(next?.template?.id);
          if (lock.current) return;
          if (!next) {
            if (r.next) show(r);
            else setBlockers(r.blockers);
          } else if (r.next?.ownerId === next.ownerId) setBlockers(r.blockers);
        } catch {
          // keep what is on screen
        }
      },
      next ? 10000 : 30000,
    );
    return () => clearInterval(t);
  }, [ask, waiting, next?.ownerId, next?.template?.id]);

  // The wording check. The owner's own text arrives already checked; only an edited text is asked about.
  useEffect(() => {
    if (!next) return;
    if (text === next.text) {
      checkNo.current += 1;
      setCheck(next.check);
      return;
    }
    const mine = ++checkNo.current;
    const t = setTimeout(
      () =>
        api
          .checkText(text, kind, next.ownerId)
          .then((c) => {
            if (checkNo.current === mine) setCheck(c);
          })
          .catch(() => {}),
      250,
    );
    return () => clearTimeout(t);
  }, [text, next]);

  const all = [...blockers];
  if (next && check && !check.ok) all.push(check.errors[0]);
  const canSend = Boolean(next) && all.length === 0 && !busy;

  const send = async () => {
    if (lock.current || !next || !canSend || Date.now() - shownAt.current < SETTLE_MS) return;
    lock.current = true;
    setBusy("send");
    const to = next;
    try {
      const r = await run(() =>
        api.send({ ownerId: to.ownerId, kind, text, templateId: to.template?.id ?? null, followupId: to.followupId, campaignId: to.campaignId, wantNext: true, nextCampaignId: campaignId }),
      );
      if (r) {
        if (r.status === "failed") toast({ text: `Not sent: ${r.errorText ?? r.errorCode}`, error: true });
        else if (r.status === "unconfirmed") toast({ text: `${to.name}: not confirmed by Telnyx yet. It is not sent again.`, error: true });
        else toast({ text: `Sent to ${to.name}` });
        onChanged?.();
      }
      // The answer brings the next owner. Without one (a refusal, or an older server) the screen asks.
      if (r && r.next !== undefined) {
        setLoaded(true);
        show({ next: r.next, blockers: r.blockers ?? [] });
      } else await load();
    } finally {
      // Released together with the new owner: the button comes back only with the next name on screen.
      lock.current = false;
      setBusy(null);
    }
  };

  const skip = async () => {
    if (lock.current || !next || next.campaignId == null) return;
    lock.current = true;
    setBusy("skip");
    try {
      await run(() => api.skip(next.ownerId, next.campaignId!));
      onChanged?.();
      await load();
    } finally {
      lock.current = false;
      setBusy(null);
    }
  };

  const changeTemplate = async () => {
    if (lock.current || !next || kind !== "first_text") return;
    const ids = campaigns.find((c) => c.id === next.campaignId)?.templateIds ?? [];
    if (ids.length < 2) return;
    const i = ids.indexOf(next.template?.id ?? -1);
    lock.current = true;
    setBusy("template");
    try {
      await load(ids[(i + 1) % ids.length]);
    } finally {
      lock.current = false;
      setBusy(null);
    }
  };

  const title = kind === "first_text" ? "New first texts" : "No-response follow-ups";
  const shown = next?.campaignId ?? campaignId;
  const menu = kind === "first_text" ? campaigns.map((c) => ({ id: c.id, name: c.name, n: c.pending })) : (due ?? []).map((c) => ({ id: c.id, name: c.name, n: c.due }));
  for (const c of menu) names.current.set(c.id, c.name);
  // A campaign worked to its end leaves the due ones; it stays in the menu while it is the one on screen.
  if (kind !== "first_text" && shown != null && menu.length && !menu.some((c) => c.id === shown)) menu.unshift({ id: shown, name: next?.campaignName ?? names.current.get(shown) ?? "Campaign", n: 0 });

  return (
    <div className="card stack">
      <div className="row between">
        <div className="row">
          <div className="title">{title}</div>
          {menu.length > 1 && (
            <select value={shown ?? ""} onChange={(e) => setCampaignId(Number(e.target.value))} disabled={Boolean(busy)}>
              {menu.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.n})
                </option>
              ))}
            </select>
          )}
          {next && <span className="muted">{next.remaining} left</span>}
        </div>
        {onClose && (
          <button className="btn small" onClick={onClose}>
            Close
          </button>
        )}
      </div>

      {!next ? (
        <div className="empty">{loaded ? (blockers[0] ?? "Nothing to send") : "Loading…"}</div>
      ) : (
        <>
          <div className="row between">
            <div>
              <div className="title">{next.name}</div>
              <div className="muted">{next.campaignName ?? ""}</div>
            </div>
            <div style={{ textAlign: "right" }}>
              <div className="mono big">{formatPhone(next.phone)}</div>
              <div className="muted">from {next.from ? formatPhone(next.from) : "—"}</div>
            </div>
          </div>
          <div className="row between">
            <span className="badge muted">{next.template?.name ?? "No template"}</span>
            {kind === "first_text" && (
              <button className="btn small" onClick={changeTemplate} disabled={Boolean(busy)}>
                Change template
              </button>
            )}
          </div>
          <textarea
            ref={box}
            className="bigtext"
            value={text}
            readOnly={Boolean(busy)}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!e.repeat) send();
              }
            }}
          />
          <div className="row between">
            <div className="row">
              {check && (
                <span className="muted">
                  {check.chars} characters · {check.segments} segment{check.segments === 1 ? "" : "s"}
                </span>
              )}
              {!next.firstName && <span className="badge warn">no first name</span>}
              {check?.errors.map((e) => (
                <span key={e} className="badge danger">
                  {e}
                </span>
              ))}
            </div>
            <div className="row">
              {kind === "first_text" && (
                <button className="btn" onClick={skip} disabled={Boolean(busy)}>
                  {busy === "skip" ? "Skipping…" : "Skip"}
                </button>
              )}
              <button className="btn primary big" onClick={send} disabled={!canSend}>
                {busy === "send" ? "Sending…" : (all[0] ?? "Send")}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
