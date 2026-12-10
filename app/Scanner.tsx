"use client";

import { Fragment, useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { breakEvenLongshot, equalProfit, type StakePlan } from "../lib/stakes";
import type { Arb, Leg, LinkKind } from "../lib/types";
import { chooseLeg, legOptions, WATCHED_BOOKS, watchedPrice } from "../lib/arbs";
import type { BookmakerOption, Scan, SportOption } from "../lib/odds";
import type { Middle } from "../lib/middles";
import { backLayPlan, type BackLay } from "../lib/backlay";
import { refreshOdds } from "./actions";

interface Props {
  scan: Scan;
  defaultBankroll: number;
  rounding: number;
  suspiciousPct: number;
  minRefreshMinutes: number;
  oddspapiCacheMinutes: number;
}

const money = (n: number) =>
  (n < 0 ? "−$" : "$") + Math.abs(n).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signedMoney = (n: number) => (n > 0.004 ? "+" : "") + money(n);
const pct = (n: number) => `${n.toFixed(2)}%`;
const money0 = (n: number) => "$" + Math.round(n).toLocaleString("en-AU");
const ROUNDING_OPTIONS = [1, 5, 10];

function startTime(iso: string) {
  return new Date(iso).toLocaleString("en-AU", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

// Prices older than this are highlighted: the bookmaker may have moved them.
const STALE_MINUTES = 15;

function shortAge(iso: string, now: number) {
  const min = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000));
  if (min < 1) return "<1m";
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h ${min % 60}m`;
  return `${Math.floor(h / 24)}d`;
}

/** How long ago the bookmaker's price was last updated, e.g. "4m". */
function PriceAge({ iso, now }: { iso?: string; now: number | null }) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return <span className="age muted">?</span>;
  if (now === null) return <span className="age" />;
  const stale = now - Date.parse(iso) > STALE_MINUTES * 60000;
  return (
    <span
      className={`age ${stale ? "stale" : ""}`}
      title={`Price last updated ${new Date(iso).toLocaleString("en-AU")}`}
      suppressHydrationWarning
    >
      {shortAge(iso, now)}
    </span>
  );
}

/** How far this price is above the next best bookmaker's, e.g. "+12.4%". */
function Edge({ leg, legs }: { leg: Leg; legs: Leg[] }) {
  if (leg.edgePct === undefined || !leg.nextBest) {
    return (
      <span className="edge muted" title="No other bookmaker offers this outcome">
        only
      </span>
    );
  }
  const top = Math.max(...legs.map((l) => l.edgePct ?? -1));
  const isOutlier = leg.edgePct > 0.05 && leg.edgePct === top;
  return (
    <span
      className={`edge ${isOutlier ? "outlier" : ""}`}
      title={`Next best: ${leg.nextBest.bookmaker} ${leg.nextBest.price.toFixed(2)}${isOutlier ? ". Biggest outlier in this arb" : ""}`}
    >
      +{leg.edgePct.toFixed(1)}%
    </span>
  );
}

const LINK_TEXT: Record<LinkKind, string> = {
  betslip: "Open the bet slip with this bet added",
  market: "Open this market",
  event: "Open this game",
};

/** The bookmaker's name, linked to the bet on their site when the API gives a link. */
function BookLink({ name, link, kind, outcome }: { name: string; link?: string; kind?: LinkKind; outcome: string }) {
  if (!link || !kind) return <>{name}</>;
  return (
    <a className="book-link" href={link} target="_blank" rel="noopener noreferrer" title={`${LINK_TEXT[kind]} on ${name} (${outcome})`}>
      {name}
      <span className="ext" aria-hidden>
        ↗
      </span>
    </a>
  );
}

const OT_TITLE =
  "Overtime: check each bookmaker's rules. Both bets must include overtime (or both be regulation time only), otherwise a game decided in overtime can lose both.";

/** One line saying how far the Bet365 (OddsPapi) step got, so a missing Bet365 can be explained. */
function bet365Summary(scan: Scan): string {
  const b = scan.bet365;
  const parts: string[] = ["Bet365 (OddsPapi):"];
  if (b.leagues.length) {
    const label = (l: Scan["bet365"]["leagues"][number]) =>
      `${l.title} #${l.tournamentId}${l.name ? ` "${l.name}"${l.category ? ` (${l.category})` : ""}` : ""}${l.games !== null ? `: ${l.games} games` : ""}`;
    parts.push(`leagues ${b.leagues.map(label).join(", ")};`);
  }
  else if (!b.errors.length) parts.push("no leagues looked up yet;");
  if (b.markets !== null) parts.push(`${b.markets} market types recognised;`);
  if (b.periods.length) parts.push(`periods used, preferred first: ${b.periods.join("; ")};`);
  if (b.oddsGames !== null) parts.push(`Bet365 odds for ${b.oddsGames} games, ${b.namedGames ?? 0} with team names.`);
  if (b.markets === 0) parts.push("No markets recognised, so no Bet365 prices can be read.");
  else if (b.oddsGames === 0) parts.push("OddsPapi returned no Bet365 odds for these leagues.");
  if (b.planBookmakers) {
    const has = b.planBookmakers.some((k) => k.toLowerCase().startsWith("bet365"));
    parts.push(
      b.planBookmakers.length
        ? `Your plan's bookmakers: ${b.planBookmakers.slice(0, 12).join(", ")}${b.planBookmakers.length > 12 ? ` and ${b.planBookmakers.length - 12} more` : ""}${has ? "." : " (no Bet365)."}`
        : "Your plan lists no bookmakers.",
    );
  }
  for (const s of b.oddsSummary) parts.push(`Odds response: ${s}.`);
  for (const l of b.leagues) {
    if (l.games === 0 && l.alternatives.length) parts.push(`Other OddsPapi leagues like ${l.title}: ${l.alternatives.join(", ")}.`);
  }
  if (b.errors.length) parts.push(`Errors: ${b.errors.length} (shown at the top).`);
  return parts.join(" ");
}

/** Bet365's and Betfair's prices for this outcome, shown even when they aren't the best. */
function Watched({ leg, showBet365 }: { leg: Leg; showBet365: boolean }) {
  const books = WATCHED_BOOKS.filter((b) => b.label !== "Bet365" || showBet365);
  return (
    <span className="watch">
      {books.map((b, i) => {
        const p = watchedPrice(leg, b.matches);
        const isLeg = p !== null && b.matches(leg.bookmakerKey);
        return (
          <Fragment key={b.label}>
            {i > 0 && " · "}
            {b.label} {p ? <span className={isLeg ? "watch-best" : undefined}>{p.price.toFixed(2)}</span> : "–"}
          </Fragment>
        );
      })}
    </span>
  );
}

function ago(iso: string | null, now: number) {
  if (!iso) return "never";
  const min = Math.round((now - Date.parse(iso)) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return `${h} h ${min % 60} min ago`;
}

export default function Scanner({ scan, defaultBankroll, rounding, suspiciousPct, minRefreshMinutes, oddspapiCacheMinutes }: Props) {
  const [now, setNow] = useState<number | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const isOT = (sportTitle: string) => scan.overtimeSports.includes(sportTitle);
  const [bankroll, setBankroll] = useState(defaultBankroll);
  const [step, setStepState] = useState(rounding);
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  // Remember the stake rounding in this browser.
  useEffect(() => {
    const saved = Number(localStorage.getItem("stakeStep"));
    if (ROUNDING_OPTIONS.includes(saved)) setStepState(saved);
  }, []);
  const setStep = (n: number) => {
    setStepState(n);
    localStorage.setItem("stakeStep", String(n));
  };

  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  // Hide games that have started: pre-match odds no longer apply.
  const arbs = now === null ? scan.arbs : scan.arbs.filter((a) => Date.parse(a.commenceTime) > now);
  const middles = now === null ? scan.middles : scan.middles.filter((m) => Date.parse(m.commenceTime) > now);
  const backLays = now === null ? scan.backLays : scan.backLays.filter((b) => Date.parse(b.commenceTime) > now);
  const started =
    scan.arbs.length - arbs.length + (scan.middles.length - middles.length) + (scan.backLays.length - backLays.length);

  const refresh = () =>
    startTransition(async () => {
      const r = await refreshOdds();
      setMessage(r.message);
    });

  return (
    <main>
      <header>
        <div>
          <h1>Arb scanner</h1>
          <p className="muted">
            {scan.sample ? (
              <>Sample data. Set <code>ODDS_API_KEY</code> to scan live odds.</>
            ) : scan.selected.length === 0 ? (
              <>No sports selected, so no API credits are being used.</>
            ) : (
              <>
                Odds updated <span suppressHydrationWarning>{now ? ago(scan.fetchedAt, now) : "…"}</span>
                {scan.credits.length > 0 && (
                  <>
                    {" · "}
                    <strong>{scan.credits.reduce((s, c) => s + c.remaining, 0).toLocaleString()}</strong> API credits left
                  </>
                )}
                {scan.usedBackup && <span className="backup-note"> · using backup key</span>}
                {scan.bet365.enabled && scan.bet365.requestsLeft !== null && (
                  <>
                    {" · "}Bet365: <strong>{scan.bet365.requestsLeft}</strong>
                    {scan.bet365.requestLimit !== null && ` of ${scan.bet365.requestLimit}`} OddsPapi requests left
                  </>
                )}
              </>
            )}
          </p>
        </div>
        <div className="refresh">
          <button onClick={refresh} disabled={pending || scan.sample || scan.selected.length === 0}>
            {pending ? "Refreshing…" : "Refresh odds"}
          </button>
          {message && <p className="muted small">{message}</p>}
        </div>
      </header>

      {scan.error && <p className="error">{scan.error}</p>}
      {scan.bet365.errors.map((e) => (
        <p key={e} className="error">{e}</p>
      ))}

      <SportPicker options={scan.options} selected={scan.selected} />
      {scan.selected.length > 0 && <BookmakerPicker books={scan.bookmakers} excluded={scan.excludedBooks} />}

      {scan.selected.length === 0 ? (
        <p className="empty">Open Sports above, pick the sports to scan, then press Scan.</p>
      ) : (
      <>
      <p className="summary">
        {middles.length > 0 && (
          <>
            <strong className="gold-text">{middles.length}</strong> middle{middles.length === 1 ? "" : "s"} ·{" "}
          </>
        )}
        {backLays.length > 0 && (
          <>
            <strong className="lay-text">{backLays.length}</strong> back &amp; lay ·{" "}
          </>
        )}
        <strong>{arbs.length}</strong> arb{arbs.length === 1 ? "" : "s"} found
        {started > 0 && <span className="muted"> · {started} hidden because the game has started</span>}
      </p>

      {middles.length > 0 && (
        <ol className="arbs middles">
          {middles.map((m) => (
            <li key={m.id} className={`middle ${open === m.id ? "open" : ""}`}>
              <button className="row" onClick={() => setOpen(open === m.id ? null : m.id)} aria-expanded={open === m.id}>
                <span className="profit">
                  <span className="badge">Middle</span>
                  +{m.hitPct.toFixed(0)}%
                  <span className="muted small">
                    {m.missPct >= 0 ? `+${m.missPct.toFixed(2)}` : m.missPct.toFixed(2)}% if it misses
                  </span>
                </span>
                <span className="event">
                  <span className="teams">
                    {m.away} @ {m.home}
                  </span>
                  <span className="muted small">
                    {m.sport} · both win on <strong className="gold-text">{m.window}</strong> ·{" "}
                    <span suppressHydrationWarning>{startTime(m.commenceTime)}</span>
                  </span>
                </span>
                <span className="legs">
                  {m.legs.map((l) => (
                    <span key={l.outcome} className="leg">
                      <span>{l.outcome}</span>
                      <strong>{l.price.toFixed(2)}</strong>
                      <span className="book">{l.bookmaker}</span>
                      <Edge leg={l} legs={m.legs} />
                      <PriceAge iso={l.lastUpdate} now={now} />
                    </span>
                  ))}
                </span>
                {isOT(m.sport) && <span className="flag ot" title={OT_TITLE}>OT</span>}
              </button>
              {open === m.id && (
                <MiddleDetail middle={m} bankroll={bankroll} setBankroll={setBankroll} step={step} setStep={setStep} now={now} />
              )}
              {open === m.id && isOT(m.sport) && <p className="ot-note">{OT_TITLE}</p>}
            </li>
          ))}
        </ol>
      )}

      {backLays.length > 0 && (
        <ol className="arbs backlays">
          {backLays.map((b) => (
            <li key={b.id} className={`backlay ${open === b.id ? "open" : ""}`}>
              <button className="row" onClick={() => setOpen(open === b.id ? null : b.id)} aria-expanded={open === b.id}>
                <span className="profit">
                  <span className="badge">Back &amp; lay</span>
                  {pct(b.profitPct)}
                  <span className="muted small">of back stake</span>
                </span>
                <span className="event">
                  <span className="teams">
                    {b.away} @ {b.home}
                  </span>
                  <span className="muted small">
                    {b.sport} · Head to head · <span suppressHydrationWarning>{startTime(b.commenceTime)}</span>
                  </span>
                </span>
                <span className="legs">
                  <span className="leg">
                    <span>Back {b.outcome}</span>
                    <strong>{b.back.price.toFixed(2)}</strong>
                    <span className="book">{b.back.bookmaker}</span>
                    <Edge leg={b.back} legs={[b.back]} />
                    <PriceAge iso={b.back.lastUpdate} now={now} />
                  </span>
                  <span className="leg">
                    <span>Lay {b.outcome}</span>
                    <strong>{b.lay.price.toFixed(2)}</strong>
                    <span className="book">{b.lay.exchange}</span>
                    <span className="edge" title="Money available at this lay price, as reported by the exchange">
                      {b.lay.liquidity === undefined ? <span className="muted">—</span> : money0(b.lay.liquidity)}
                    </span>
                    <PriceAge iso={b.lay.lastUpdate} now={now} />
                  </span>
                </span>
              </button>
              {open === b.id && (
                <BackLayDetail item={b} bankroll={bankroll} setBankroll={setBankroll} step={step} setStep={setStep} now={now} />
              )}
            </li>
          ))}
        </ol>
      )}

      {arbs.length === 0 ? (
        <p className="empty">No markets under 100% right now.</p>
      ) : (
        <ol className="arbs">
          {arbs.map((a) => (
            <li key={a.id} className={open === a.id ? "open" : ""}>
              <button className="row" onClick={() => setOpen(open === a.id ? null : a.id)} aria-expanded={open === a.id}>
                <span className="profit">
                  {pct(a.profitPct)}
                  <span className="muted small">market {pct(a.marketPct)}</span>
                </span>
                <span className="event">
                  <span className="teams">
                    {a.away} @ {a.home}
                  </span>
                  <span className="muted small">
                    {a.sport} · {a.marketLabel} · <span suppressHydrationWarning>{startTime(a.commenceTime)}</span>
                  </span>
                </span>
                <span className="legs">
                  {a.legs.map((l) => (
                    <span key={l.outcome} className="leg">
                      <span>{l.outcome}</span>
                      <strong>{l.price.toFixed(2)}</strong>
                      <span className="book">{l.bookmaker}</span>
                      <Edge leg={l} legs={a.legs} />
                      <PriceAge iso={l.lastUpdate} now={now} />
                      <Watched leg={l} showBet365={scan.bet365.enabled} />
                    </span>
                  ))}
                </span>
                {a.profitPct > suspiciousPct && <span className="flag" title="Unusually high: check the odds are still live before betting">check odds</span>}
                {isOT(a.sport) && <span className="flag ot" title={OT_TITLE}>OT</span>}
              </button>
              {open === a.id && <Detail arb={a} bankroll={bankroll} setBankroll={setBankroll} step={step} setStep={setStep} now={now} />}
              {open === a.id && isOT(a.sport) && <p className="ot-note">{OT_TITLE}</p>}
            </li>
          ))}
        </ol>
      )}

      </>
      )}

      <footer className="muted small">
        <p>
          {scan.sports.map((s, i) => (
            <span key={s.title} title={s.error}>
              {i > 0 && " · "}
              {s.title}: {s.error ?? `${s.events} games`}
              {s.bet365 !== undefined && !s.error && ` (Bet365 on ${s.bet365})`}
            </span>
          ))}
        </p>
        {scan.bet365.enabled && scan.selected.length > 0 && <p>{bet365Summary(scan)}</p>}
        <p>
          Back &amp; lay (blue) backs an outcome at a bookmaker and lays it on Betfair, for the same profit either way;
          liquidity is the money Betfair reports at that lay price. Middles (gold) are two bets on different lines of the same game: if the result lands between the lines, both win;
          otherwise one wins and you still break even or better. Odds move fast and bookmakers can void or limit bets. Check every price on the bookmaker's site before
          placing, and place the longest odds first. The % next to each price is how far it is above the next best bookmaker's price for the same outcome; the
          biggest outlier in each arb is highlighted, and is the price most likely to be a mistake or to move. Bookmaker names with ↗ open the bet on their site in a new tab: the bet slip where the bookmaker supports it,
          otherwise the market or game page. Times next to each price show how long ago the bookmaker last updated it; prices older than {STALE_MINUTES} minutes
          are highlighted. Betfair odds are shown as listed; stakes and profits allow for its commission (see
          BETFAIR_COMMISSION in config.ts). Back &amp; lay isn't shown for ice hockey, where bookmakers' 60-minute prices and
          Betfair's including-overtime market settle differently. Refresh is limited to once every {minRefreshMinutes} minutes to save API credits.
          {" "}Arbs and middles marked OT are in sports with overtime: their prices should all include it, but check each bookmaker&apos;s
          rules before betting. Bookmakers known to price a sport on regulation time only are left out of it (see REGULATION_TIME_BOOKS in config.ts).
          {scan.bet365.enabled &&
            ` Bet365 prices come from OddsPapi, are matched to games by team names and start time, and are refreshed every ${oddspapiCacheMinutes} minutes (Refresh odds doesn't refetch them, to save requests).`}
        </p>
      </footer>
    </main>
  );
}

interface DetailProps {
  arb: Arb;
  bankroll: number;
  setBankroll: (n: number) => void;
  step: number;
  setStep: (n: number) => void;
  now: number | null;
}

const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/** Choose which sports to scan. The choice is kept in a cookie so the server only fetches those. */
function SportPicker({ options, selected }: { options: SportOption[]; selected: string[] }) {
  const router = useRouter();
  const [draft, setDraft] = useState<string[]>(selected);
  const [pending, startTransition] = useTransition();

  useEffect(() => setDraft(selected), [selected.join(",")]);

  const toggle = (key: string) =>
    setDraft((d) => (d.includes(key) ? d.filter((k) => k !== key) : [...d, key]));
  const changed = draft.slice().sort().join(",") !== selected.slice().sort().join(",");
  const cost = options.filter((o) => o.active && draft.includes(o.key)).reduce((s, o) => s + o.cost, 0);

  const [expanded, setExpanded] = useState(false);
  const apply = () => {
    document.cookie = `sports=${draft.join(",")}; path=/; max-age=${COOKIE_MAX_AGE}; samesite=lax`;
    startTransition(() => router.refresh());
  };
  const selectedTitles = options.filter((o) => selected.includes(o.key)).map((o) => o.title);

  return (
    <section className={`picker ${expanded ? "" : "collapsed"}`}>
      <div className="picker-head">
        <button className="picker-toggle" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          <span className="caret">{expanded ? "▾" : "▸"}</span>
          <h2>
            Sports{" "}
            <span className="muted small">
              {selectedTitles.length ? selectedTitles.join(", ") : "none selected: click to choose"}
              {pending && " · scanning…"}
            </span>
          </h2>
        </button>
        {expanded && (
          <span className="picker-links">
            <button onClick={() => setDraft(options.filter((o) => o.active).map((o) => o.key))}>All in season</button>
            <button onClick={() => setDraft([])}>None</button>
          </span>
        )}
      </div>
      {expanded && (
      <>
      <div className="chips">
        {options.map((o) => (
          <label key={o.key} className={`chip ${draft.includes(o.key) ? "on" : ""} ${o.active ? "" : "off-season"}`}>
            <input type="checkbox" checked={draft.includes(o.key)} disabled={!o.active} onChange={() => toggle(o.key)} />
            {o.title}
            {!o.active && <span className="small"> · off season</span>}
          </label>
        ))}
      </div>
      <div className="picker-foot">
        <button className="primary" onClick={apply} disabled={!changed || pending}>
          {pending ? "Scanning…" : "Scan"}
        </button>
        <span className="muted small">
          {draft.length === 0
            ? "Nothing selected: no credits used."
            : `Up to ${cost} credits per scan. Sports scanned recently come from the cache for free.`}
        </span>
      </div>
      </>
      )}
    </section>
  );
}

/**
 * Choose which bookmakers to use. Changes apply straight away and cost no
 * credits: arbs are worked out again from the cached odds.
 */
function BookmakerPicker({ books, excluded }: { books: BookmakerOption[]; excluded: string[] }) {
  const router = useRouter();
  const [off, setOff] = useState<string[]>(excluded);
  const [pending, startTransition] = useTransition();
  const [expanded, setExpanded] = useState(false);

  useEffect(() => setOff(excluded), [excluded.join(",")]);

  const save = (next: string[]) => {
    setOff(next);
    document.cookie = `excludeBooks=${next.join(",")}; path=/; max-age=${COOKIE_MAX_AGE}; samesite=lax`;
    startTransition(() => router.refresh());
  };
  const toggle = (key: string) => save(off.includes(key) ? off.filter((k) => k !== key) : [...off, key]);

  // Keep exclusions for bookmakers missing from this scan, so they stay off next time.
  const shown = new Set(books.map((b) => b.key));
  const hidden = off.filter((k) => !shown.has(k));
  const allOn = books.every((b) => !off.includes(b.key));
  const onCount = books.filter((b) => !off.includes(b.key)).length;

  return (
    <section className={`picker ${expanded ? "" : "collapsed"}`}>
      <div className="picker-head">
        <button className="picker-toggle" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          <span className="caret">{expanded ? "▾" : "▸"}</span>
          <h2>
            Bookmakers{" "}
            <span className="muted small">
              {books.length === 0 ? "" : `${onCount} of ${books.length} included`}
              {pending && " · updating…"}
            </span>
          </h2>
        </button>
        {expanded && books.length > 0 && (
          <button className="toggle-all" onClick={() => save(allOn ? [...hidden, ...books.map((b) => b.key)] : hidden)}>
            {allOn ? "Deselect all" : "Select all"}
          </button>
        )}
      </div>
      {!expanded ? null : books.length === 0 ? (
        <p className="muted small">The bookmakers in your scan will show here.</p>
      ) : (
        <div className="chips">
          {books.map((b) => (
            <label key={b.key} className={`chip ${off.includes(b.key) ? "" : "on"}`}>
              <input type="checkbox" checked={!off.includes(b.key)} onChange={() => toggle(b.key)} />
              {b.title}
            </label>
          ))}
        </div>
      )}
    </section>
  );
}

function StakeControls({ bankroll, setBankroll, step, setStep }: Omit<DetailProps, "arb" | "now">) {
  return (
    <div className="controls">
      <label>
        Amount to bet{" "}
        <span className="money-input">
          $
          <input
            type="number"
            min={1}
            step={10}
            value={Number.isFinite(bankroll) ? bankroll : ""}
            onChange={(e) => setBankroll(e.target.valueAsNumber)}
          />
        </span>
      </label>
      <div className="rounding" role="radiogroup" aria-label="Round stakes to">
        <span>Round stakes to</span>
        {ROUNDING_OPTIONS.map((n) => (
          <button key={n} role="radio" aria-checked={step === n} className={step === n ? "on" : ""} onClick={() => setStep(n)}>
            ${n}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Stakes for a middle: the same return whichever single bet wins, and both returns if the middle hits. */
function MiddleDetail({ middle, bankroll, setBankroll, step, setStep, now }: Omit<DetailProps, "arb"> & { middle: Middle }) {
  const prices = middle.legs.map((l) => l.effectivePrice);
  const plan = bankroll > 0 ? equalProfit(prices, bankroll, step) : null;
  const both = plan ? plan.rows[0].payout + plan.rows[1].payout - plan.totalStake : 0;

  return (
    <div className="detail">
      <StakeControls bankroll={bankroll} setBankroll={setBankroll} step={step} setStep={setStep} />
      {plan && (
        <div className="plans">
          <p className="middle-hit">
            If the result is <strong>{middle.window}</strong>, both bets win:{" "}
            <strong className="gold-text">{signedMoney(both)}</strong>
            <span className="muted">
              {" "}
              ({middle.hits} winning number{middle.hits === 1 ? "" : "s"})
            </span>
          </p>
          <PlanTable
            title="Stakes, and the result if only one bet wins"
            note={
              (middle.missPct >= 0
                ? "This is also an arb: you make a profit even if the middle misses."
                : "If the result misses the middle, one bet wins and you lose a little.") +
              (middle.canPush
                ? " A whole-number line can land exactly: that bet is refunded and the other one wins."
                : "")
            }
            legs={middle.legs}
            plan={plan}
            now={now}
            allowLoss={middle.missPct < 0}
          />
        </div>
      )}
    </div>
  );
}

/** Stakes for a back-and-lay: the back stake at the bookmaker, the lay stake and liability on the exchange. */
function BackLayDetail({ item, bankroll, setBankroll, step, setStep, now }: Omit<DetailProps, "arb"> & { item: BackLay }) {
  const { back, lay } = item;
  const backStake = step > 0 ? Math.max(step, Math.round(bankroll / step) * step) : bankroll;
  const plan = bankroll > 0 ? backLayPlan(backStake, back.effectivePrice, lay) : null;
  // The biggest back stake the reported liquidity can cover.
  const maxBack = lay.liquidity !== undefined ? (lay.liquidity * (lay.price - lay.commission)) / back.effectivePrice : undefined;
  const short = plan && lay.liquidity !== undefined && plan.layStake > lay.liquidity;

  return (
    <div className="detail">
      <StakeControls bankroll={bankroll} setBankroll={setBankroll} step={step} setStep={setStep} />
      <p className="muted small">
        The amount is your back stake at the bookmaker, rounded to ${step}. The lay stake on {lay.exchange} is exact, to the
        cent, so the result is the same either way.
      </p>
      {plan && (
        <div className="plans">
          <section>
            <table>
              <thead>
                <tr>
                  <th>Bet</th>
                  <th>Where</th>
                  <th className="num">Odds</th>
                  <th className="num">Stake</th>
                  <th className="num" title="What you lose on the exchange if the outcome wins">Liability</th>
                  <th className="num" title="Money available at this lay price, as reported by the exchange">Liquidity</th>
                  <th className="num">Updated</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Back {item.outcome}</td>
                  <td>
                    <BookLink name={back.bookmaker} link={back.link} kind={back.linkKind} outcome={item.outcome} />
                  </td>
                  <td className="num">{back.price.toFixed(2)}</td>
                  <td className="num">{money(plan.backStake)}</td>
                  <td className="num muted">–</td>
                  <td className="num muted">–</td>
                  <td className="num">
                    <PriceAge iso={back.lastUpdate} now={now} />
                  </td>
                </tr>
                <tr>
                  <td>Lay {item.outcome}</td>
                  <td>
                    <BookLink name={lay.exchange} link={lay.link} kind={lay.linkKind} outcome={item.outcome} />
                    <span className="muted small"> · {(lay.commission * 100).toFixed(0)}% commission</span>
                  </td>
                  <td className="num">{lay.price.toFixed(2)}</td>
                  <td className="num">{money(plan.layStake)}</td>
                  <td className="num">{money(plan.liability)}</td>
                  <td className={`num ${short ? "neg" : ""}`}>{lay.liquidity === undefined ? "not reported" : money(lay.liquidity)}</td>
                  <td className="num">
                    <PriceAge iso={lay.lastUpdate} now={now} />
                  </td>
                </tr>
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={3}>Money needed (back stake + liability)</td>
                  <td className="num" colSpan={2}>
                    {money(plan.capital)}
                  </td>
                  <td colSpan={2} />
                </tr>
              </tfoot>
            </table>
          </section>
          <p className="middle-hit lay-hit">
            If {item.outcome} wins: <strong className={plan.ifWins >= 0 ? "pos" : "neg"}>{signedMoney(plan.ifWins)}</strong>
            {" · "}If {item.outcome} doesn't win:{" "}
            <strong className={plan.ifLoses >= 0 ? "pos" : "neg"}>{signedMoney(plan.ifLoses)}</strong>
            <span className="muted small"> (after {(lay.commission * 100).toFixed(0)}% commission)</span>
          </p>
          {lay.liquidity === undefined ? (
            <p className="muted small">
              {lay.exchange} didn't report how much is available at this price. Check the exchange before betting: if there
              isn't enough, part of the lay may only match at worse odds.
            </p>
          ) : short ? (
            <p className="warn small">
              Only {money(lay.liquidity)} is available at {lay.price.toFixed(2)}, but the lay stake is {money(plan.layStake)}.
              The rest may only match at worse odds. A back stake of about {money(Math.floor(maxBack!))} or less fits.
            </p>
          ) : (
            <p className="muted small">
              {money(lay.liquidity)} is available at this lay price, enough for a back stake of up to about{" "}
              {money(Math.floor(maxBack!))}.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function Detail({ arb, bankroll, setBankroll, step, setStep, now }: DetailProps) {
  // Which bookmaker to use for each outcome: 0 is the best price, then the others in order.
  const [choice, setChoice] = useState<Record<string, number>>({});
  const choose = (outcome: string, index: number) => setChoice((c) => ({ ...c, [outcome]: index }));
  const changed = Object.values(choice).some((i) => i > 0);

  const legs = arb.legs.map((l) => chooseLeg(l, choice[l.outcome] ?? 0));
  const prices = legs.map((l) => l.effectivePrice);
  const implied = prices.reduce((s, p) => s + 1 / p, 0);
  const isArb = implied < 1;
  const valid = bankroll > 0;
  const even = valid ? equalProfit(prices, bankroll, step) : null;
  const longshot = valid ? breakEvenLongshot(prices, bankroll, step) : null;
  const longLeg = legs[prices.indexOf(Math.max(...prices))];

  return (
    <div className="detail">
      <StakeControls bankroll={bankroll} setBankroll={setBankroll} step={step} setStep={setStep} />
      {changed && (
        <p className={isArb ? "choice-note" : "warn"}>
          {isArb ? (
            <>
              With your bookmaker choices: <strong>{pct((1 / implied - 1) * 100)}</strong> profit (best prices:{" "}
              {pct(arb.profitPct)}).
            </>
          ) : (
            <>
              With these bookmakers it's no longer an arb (market {pct(implied * 100)}): at least one result loses money.
            </>
          )}{" "}
          <button className="link-btn" onClick={() => setChoice({})}>
            Use the best prices
          </button>
        </p>
      )}
      {even && longshot && (
        <div className="plans">
          <PlanTable
            title="Recommended: same profit whatever happens"
            legs={arb.legs}
            plan={even}
            now={now}
            chosen={choice}
            onChoose={choose}
            allowLoss={!isArb}
          />
          <PlanTable
            title={`Break even if ${longLeg.outcome} wins (the least likely result)`}
            note={
              longshot.rows.every((r, i) => r.stake === even.rows[i].stake)
                ? `With stakes rounded to $${step}, this comes out the same as the split above. Try a smaller rounding or a bigger amount.`
                : "Puts just enough on the longest odds to get your money back, so the other results pay more."
            }
            legs={arb.legs}
            plan={longshot}
            now={now}
            chosen={choice}
            onChoose={choose}
            allowLoss={!isArb}
          />
        </div>
      )}
    </div>
  );
}

/** Every bookmaker's odds for one outcome, best first, with how far each is below the best. */
function OtherOdds({ leg, now, chosenIndex = 0 }: { leg: Leg; now: number | null; chosenIndex?: number }) {
  const rows = [
    {
      bookmaker: leg.bookmaker,
      price: leg.price,
      effectivePrice: leg.effectivePrice,
      lastUpdate: leg.lastUpdate,
      link: leg.link,
      linkKind: leg.linkKind,
      best: true,
    },
    ...(leg.others ?? []).map((o) => ({ ...o, best: false })),
  ];
  return (
    <table className="others">
      <thead>
        <tr>
          <th>{leg.outcome}: all bookmakers</th>
          <th className="num">Odds</th>
          <th className="num">vs best</th>
          <th className="num">Updated</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((o, i) => (
          <tr key={o.bookmaker} className={i === chosenIndex ? "best" : ""}>
            <td>
              <BookLink name={o.bookmaker} link={o.link} kind={o.linkKind} outcome={leg.outcome} />
              {i === chosenIndex && <span className="muted small"> · used in this arb</span>}
            </td>
            <td className="num">
              {o.price.toFixed(2)}
              {o.effectivePrice !== o.price && <span className="muted small"> ({o.effectivePrice.toFixed(3)})</span>}
            </td>
            <td className="num">{o.best ? "best" : `${((o.effectivePrice / leg.effectivePrice - 1) * 100).toFixed(1)}%`}</td>
            <td className="num">
              <PriceAge iso={o.lastUpdate} now={now} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PlanTable({
  title,
  note,
  legs,
  plan,
  now,
  allowLoss = false,
  chosen,
  onChoose,
}: {
  title: string;
  note?: string;
  legs: Leg[]; // the original legs, best prices
  plan: StakePlan; // stakes for the chosen prices
  now: number | null;
  allowLoss?: boolean;
  chosen?: Record<string, number>; // outcome -> index into legOptions
  onChoose?: (outcome: string, index: number) => void;
}) {
  const [shown, setShown] = useState<string[]>([]);
  const toggle = (outcome: string) =>
    setShown((s) => (s.includes(outcome) ? s.filter((o) => o !== outcome) : [...s, outcome]));

  return (
    <section>
      <h3>{title}</h3>
      {note && <p className="muted small">{note}</p>}
      {!allowLoss && plan.minProfit < -0.004 && (
        <p className="warn small">
          Rounding means one result loses money here. Try smaller rounding or a bigger amount.
        </p>
      )}
      <table>
        <thead>
          <tr>
            <th>If this wins</th>
            <th>Bookmaker</th>
            <th className="num">Odds</th>
            <th className="num" title="How far this price is above the next best bookmaker's">Above next</th>
            <th className="num" title="How long ago the bookmaker last updated this price">Updated</th>
            <th className="num">Stake</th>
            <th className="num">Return</th>
            <th className="num">Profit</th>
          </tr>
        </thead>
        <tbody>
          {legs.map((original, i) => {
            const r = plan.rows[i];
            const isOpen = shown.includes(original.outcome);
            const idx = chosen?.[original.outcome] ?? 0;
            const l = chooseLeg(original, idx);
            const options = legOptions(original);
            return (
              <Fragment key={l.outcome}>
              <tr>
                <td>{l.outcome}</td>
                <td>
                  {onChoose && options.length > 1 ? (
                    <span className="book-choice">
                      <select
                        value={idx}
                        onChange={(e) => onChoose(original.outcome, Number(e.target.value))}
                        aria-label={`Bookmaker for ${original.outcome}`}
                        title="Pick a different bookmaker for this bet"
                      >
                        {options.map((o, k) => (
                          <option key={o.bookmaker} value={k}>
                            {o.bookmaker} {o.price.toFixed(2)}
                            {k === 0 ? " (best)" : ` (${((o.effectivePrice / original.effectivePrice - 1) * 100).toFixed(1)}%)`}
                          </option>
                        ))}
                      </select>
                      {l.link && l.linkKind && <BookLink name="" link={l.link} kind={l.linkKind} outcome={l.outcome} />}
                    </span>
                  ) : (
                    <BookLink name={l.bookmaker} link={l.link} kind={l.linkKind} outcome={l.outcome} />
                  )}
                </td>
                <td className="num">
                  {l.price.toFixed(2)}
                  {l.effectivePrice !== l.price && (
                    <span className="muted small" title="After exchange commission">
                      {" "}
                      ({l.effectivePrice.toFixed(3)})
                    </span>
                  )}
                </td>
                <td className="num">
                  {idx > 0 ? (
                    <span className="muted small" title={`The best price is ${original.bookmaker} ${original.price.toFixed(2)}`}>
                      {((l.effectivePrice / original.effectivePrice - 1) * 100).toFixed(1)}% vs best
                    </span>
                  ) : l.others?.length ? (
                    <button
                      className="others-btn"
                      onClick={() => toggle(l.outcome)}
                      aria-expanded={isOpen}
                      title={isOpen ? "Hide other bookmakers" : `Show all ${l.others.length + 1} bookmakers' odds for ${l.outcome}`}
                    >
                      <Edge leg={l} legs={legs} />
                      <span className="muted small next"> vs {l.nextBest!.price.toFixed(2)}</span>
                      <span className="caret">{isOpen ? "▴" : "▾"}</span>
                    </button>
                  ) : (
                    <Edge leg={l} legs={legs} />
                  )}
                </td>
                <td className="num">
                  <PriceAge iso={l.lastUpdate} now={now} />
                </td>
                <td className="num">{money(r.stake)}</td>
                <td className="num">{money(r.payout)}</td>
                <td className={`num ${r.profit > 0.004 ? "pos" : r.profit < -0.004 ? "neg" : ""}`}>{signedMoney(r.profit)}</td>
              </tr>
              {isOpen && l.others && (
                <tr className="others-row">
                  <td colSpan={8}>
                    <OtherOdds leg={original} now={now} chosenIndex={idx} />
                  </td>
                </tr>
              )}
              </Fragment>
            );
          })}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={5}>Total staked</td>
            <td className="num">{money(plan.totalStake)}</td>
            <td colSpan={2} />
          </tr>
        </tfoot>
      </table>
    </section>
  );
}
