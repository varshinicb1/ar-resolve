// DenyFix for Oryx, phase 1 screens (ADR 0130). One idea per screen:
// Results (three numbers), Work list, Finding (proof and decision), Denials, Load.
import { useCallback, useEffect, useState } from 'react';
import { api, session, errorText } from '../api.ts';
import './denyfix.css';
import { Results, WorkList, Finding, Denials, Load, dfxGo } from './screens.tsx';

export interface DfxScope { tenantId: string; tenantName: string; clientId: string; clientName: string; roles: string[] }
interface Me { userId: string; displayName: string; scopes: DfxScope[]; environment: string }

function SignIn({ onDone }: { onDone: () => void }) {
  const [people, setPeople] = useState<{ userId: string; displayName: string }[]>([]);
  const [auth, setAuth] = useState<{ sso: boolean; devLogin: boolean } | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.get<{ sso: boolean; devLogin: boolean }>('/api/auth/config').then((a) => {
      setAuth(a);
      if (a.devLogin) api.get<typeof people>('/api/dev/users').then((u) => setPeople(u.filter((p) => p.userId.startsWith('u_dfx_')))).catch((e) => setErr(errorText(e)));
    }).catch((e) => setErr(errorText(e)));
  }, []);
  return (
    <div className="dfx-signin">
      <img src="/denyfix-logo.png" alt="DenyFix.AI" />
      <h1 className="dfx-h1">Sign in.</h1>
      {auth?.devLogin && <p className="dfx-sub">Invented people and invented claims. No patient data.</p>}
      {auth?.sso && <div style={{ marginTop: 40 }}><button className="dfx-primary" onClick={() => location.assign(`/api/auth/login?returnTo=${encodeURIComponent('/' + location.hash)}`)}>Continue with single sign-on</button></div>}
      {err && <div className="dfx-alert">{err}</div>}
      <div className="dfx-people">
        {people.map((p) => (
          <button key={p.userId} onClick={async () => {
            try { const { token } = await api.post<{ token: string }>('/api/dev/login', { userId: p.userId }); session.setToken(token); onDone(); } catch (e) { setErr(errorText(e)); }
          }}>{p.displayName}</button>
        ))}
      </div>
    </div>
  );
}

export function DenyFix({ route }: { route: string }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [scopeKey, setScopeKey] = useState('');

  const loadMe = useCallback(async () => {
    if (!session.token) {
      try { session.csrf = (await api.get<{ csrfToken: string }>('/api/auth/session')).csrfToken; } catch { setMe(null); setLoaded(true); return; }
    }
    try {
      const m = await api.get<Me>('/api/me');
      const cur = m.scopes.find((s) => s.tenantId === session.tenantId && s.clientId === session.clientId);
      const pick = cur && cur.tenantId === 'tn_revgen' ? cur : m.scopes.find((s) => s.tenantId === 'tn_revgen') ?? cur ?? m.scopes[0];
      if (pick) { session.setScope(pick.tenantId, pick.clientId); setScopeKey(`${pick.tenantId}/${pick.clientId}`); }
      setMe(m);
    } catch { session.clear(); setMe(null); }
    setLoaded(true);
  }, []);
  useEffect(() => { loadMe(); }, [loadMe]);

  if (!loaded) return <div className="dfx" />;
  if (!me) return <div className="dfx"><SignIn onDone={loadMe} /></div>;

  const parts = route.split('?')[0].split('/').filter(Boolean).slice(1); // after "denyfix"
  const params = new URLSearchParams(route.split('?')[1] ?? '');
  const screen = parts[0] ?? 'results';
  const scope = me.scopes.find((s) => `${s.tenantId}/${s.clientId}` === scopeKey);
  const roles = scope?.roles ?? [];
  const nav: [string, string][] = [['results', 'Results'], ['work', 'Work list'], ['denials', 'Denials'], ['load', 'Load']];

  return (
    <div className="dfx">
      <header className="dfx-head">
        <a href="#/denyfix" aria-label="DenyFix results"><img src="/denyfix-logo.png" alt="DenyFix.AI" /></a>
        <nav className="dfx-nav" aria-label="DenyFix">
          {nav.map(([k, label]) => <a key={k} href={`#/denyfix/${k}`} aria-current={screen === k || (screen === 'finding' && k === 'work') ? 'page' : undefined}>{label}</a>)}
        </nav>
        <div className="dfx-who">
          <label htmlFor="dfx-practice" style={{ position: 'absolute', left: -9999 }}>Practice</label>
          <select id="dfx-practice" value={scopeKey} onChange={(e) => {
            const s = me.scopes.find((x) => `${x.tenantId}/${x.clientId}` === e.target.value)!;
            session.setScope(s.tenantId, s.clientId); setScopeKey(e.target.value); dfxGo('');
          }}>
            {me.scopes.map((s) => <option key={`${s.tenantId}/${s.clientId}`} value={`${s.tenantId}/${s.clientId}`}>{s.clientName}</option>)}
          </select>
          <span>{me.displayName}</span>
          <button className="dfx-link" onClick={async () => {
            let end: string | null = null;
            if (!session.token && session.csrf) { try { end = (await api.post<{ endSessionUrl: string | null }>('/api/auth/logout')).endSessionUrl; } catch { /* gone */ } }
            session.clear(); setMe(null);
            if (end) location.assign(end);
          }}>Sign out</button>
        </div>
      </header>
      {me.environment === 'synthetic' && <div className="dfx-env">Invented data · Read only toward Oryx · Nothing is sent to insurers</div>}
      <main key={scopeKey} className="dfx-page">
        {screen === 'results' && <Results practice={scope?.clientName ?? ''} />}
        {screen === 'work' && <WorkList params={params} />}
        {screen === 'finding' && parts[1] && <Finding id={parts[1]} roles={roles} />}
        {screen === 'denials' && <Denials />}
        {screen === 'load' && <Load roles={roles} synthetic={me.environment === 'synthetic'} />}
      </main>
    </div>
  );
}
