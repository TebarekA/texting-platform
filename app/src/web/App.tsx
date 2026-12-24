import { useEffect, useRef, useState } from "react";
import { api, loadSession, logout, setLogoutHandler } from "./api";
import { usePulse } from "./pulse";
import { ToastProvider, UserContext } from "./ui";
import { can } from "../shared/permissions";
import type { HealthResponse, Me } from "../shared/types";
import { MyTasks } from "./screens/MyTasks";
import { Inbox } from "./screens/Inbox";
import { Contacts } from "./screens/Contacts";
import { Campaigns } from "./screens/Campaigns";
import { Import } from "./screens/Import";
import { Templates } from "./screens/Templates";
import { Analytics } from "./screens/Analytics";
import { Settings } from "./screens/Settings";
import { ImportIndicator } from "./components/ImportIndicator";

// `needs`: null = every login; "admin" = admins only; otherwise the Role control switch that opens the screen to a VA.
const SCREENS = [
  { id: "tasks", label: "My Tasks", el: MyTasks, needs: null },
  { id: "inbox", label: "Inbox", el: Inbox, needs: null },
  { id: "contacts", label: "Contacts", el: Contacts, needs: null },
  { id: "campaigns", label: "Campaigns", el: Campaigns, needs: "campaigns" },
  { id: "import", label: "Import", el: Import, needs: "import" },
  { id: "templates", label: "Templates", el: Templates, needs: "templates" },
  { id: "analytics", label: "Analytics", el: Analytics, needs: "analyticsAll" },
  { id: "settings", label: "Settings", el: Settings, needs: "admin" },
] as const;

// A switch flipped in Settings → Role control shows on the VA's open screen within seconds, without a new login.
function KeepMeCurrent({ me, onChange }: { me: Me; onChange: (m: Me) => void }) {
  const { pulse } = usePulse();
  const seen = useRef(0);
  useEffect(() => {
    if (seen.current !== 0 && pulse !== 0 && pulse !== seen.current) {
      api
        .me()
        .then((m) => {
          if (JSON.stringify(m) !== JSON.stringify(me)) onChange(m);
        })
        .catch(() => {});
    }
    if (pulse !== 0) seen.current = pulse;
  }, [pulse]);
  return null;
}

function useHash(): string {
  const [hash, setHash] = useState(() => location.hash.replace("#", "") || "tasks");
  useEffect(() => {
    const on = () => setHash(location.hash.replace("#", "") || "tasks");
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return hash;
}

function Login({ onDone }: { onDone: (me: Me) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onDone(await api.login(email, password));
    } catch (err: any) {
      setError(err.message ?? "Could not log in");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="login">
      <form className="modal" onSubmit={submit}>
        <h1>Texting Platform</h1>
        <label className="field">
          Email
          <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
        </label>
        <label className="field">
          Password
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <span className="badge danger">{error}</span>}
        <button className="btn primary big" disabled={busy || !email || !password}>
          {busy ? "Logging in…" : "Log in"}
        </button>
      </form>
    </div>
  );
}

export function App() {
  const hash = useHash();
  const [me, setMe] = useState<Me | null>(() => loadSession()?.user ?? null);
  const [health, setHealth] = useState<HealthResponse | null>(null);

  useEffect(() => {
    setLogoutHandler(() => setMe(null));
    if (loadSession()) api.me().then(setMe).catch(() => {});
  }, []);

  useEffect(() => {
    const tick = () => api.health().then(setHealth).catch(() => setHealth(null));
    tick();
    const t = setInterval(tick, 15000);
    return () => clearInterval(t);
  }, []);

  if (!me) return <Login onDone={setMe} />;

  const screens = SCREENS.filter((s) => s.needs === null || (s.needs === "admin" ? me.role === "admin" : can(me, s.needs)));
  const current = screens.find((s) => s.id === hash) ?? screens[0];
  const Screen = current.el;

  return (
    <UserContext.Provider value={me}>
      <ToastProvider>
        <KeepMeCurrent me={me} onChange={setMe} />
        <div className="app">
          <nav className="nav">
            <div className="brand">
              Texting Platform
              <div className="mode">
                {!health ? (
                  <span className="badge danger">Server off</span>
                ) : health.mode === "simulated" ? (
                  <span className="badge warn">Simulation</span>
                ) : health.activation === "testing" ? (
                  <span className="badge">Testing</span>
                ) : (
                  <span className="badge danger">Live</span>
                )}
              </div>
            </div>
            {screens.map((s) => (
              <a key={s.id} href={"#" + s.id} className={s.id === current.id ? "active" : ""}>
                {s.label}
              </a>
            ))}
            <div className="spacer" />
            <div className="user">
              <div>{me.firstName || me.name}</div>
              <button className="link" onClick={logout}>
                Log out
              </button>
            </div>
          </nav>
          <main className="page">
            {current.id !== "import" && <ImportIndicator />}
            <Screen />
          </main>
        </div>
      </ToastProvider>
    </UserContext.Provider>
  );
}
