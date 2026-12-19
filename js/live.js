/* Live scores from ESPN's public scoreboard. Used by the site (every minute while games are on)
   and by tools/sync-scores.js (the scheduled GitHub Action that saves final scores). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./scoring.js'));
  else root.Live = factory(root.Scoring);
})(typeof self !== 'undefined' ? self : this, function (Scoring) {
  const BASE = 'https://site.api.espn.com/apis/site/v2/sports/football/college-football/';
  const URL = BASE + 'scoreboard';
  const BEFORE = 30 * 60e3;   // start asking 30 minutes before kickoff
  const clone = x => JSON.parse(JSON.stringify(x));

  /** ESPN files games by US Eastern date: an 8:30pm ET kickoff is 01:30Z the next day. */
  function etDate(iso) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date(iso)).replace(/-/g, '');
  }

  /** Games worth asking ESPN about: kicked off (or about to) and no final score saved yet. */
  function watchList(games, now = Date.now()) {
    return games.filter(g => !g.scores && g.kickoff && now >= new Date(g.kickoff).getTime() - BEFORE);
  }

  async function fetchEvents(dates, fetchFn = fetch) {
    const events = [];
    for (const d of dates) {
      const r = await fetchFn(`${URL}?seasontype=3&limit=100&dates=${d}`);
      if (!r.ok) throw new Error(`ESPN scoreboard ${d}: HTTP ${r.status}`);
      const j = await r.json();
      for (const e of j.events || []) {
        const c = e.competitions && e.competitions[0];
        if (!c || !c.competitors || c.competitors.length !== 2) continue;
        const t = c.status.type;
        const p = c.situation && c.situation.lastPlay && c.situation.lastPlay.probability;
        events.push({
          id: e.id, state: t.state, completed: !!t.completed, detail: t.shortDetail || t.detail || '',
          teams: c.competitors.map(x => ({ espn: String(x.team.id), home: x.homeAway === 'home', score: x.score === '' || x.score == null ? null : Number(x.score) })),
          homeWin: p && typeof p.homeWinPercentage === 'number' ? p.homeWinPercentage : null,
        });
      }
    }
    return events;
  }

  /**
   * Match ESPN events to our games. Returns a copy of `games` with ESPN finals filled in,
   * the ids of those finals, and the games in progress ({ scores, detail }).
   * A final fills in the next round's slot, so matching repeats until nothing changes.
   */
  function merge(games, teams, events) {
    const ourId = {};
    for (const t of teams) if (t.espn) ourId[String(t.espn)] = t.id;
    const out = clone(games);
    const finals = [], eventIds = {};
    let live = {};
    for (let pass = 0; pass < 5; pass++) {
      let changed = false;
      live = {};
      for (const g of Scoring.resolveGames(out)) {
        if (g.complete || !g.teams[0] || !g.teams[1]) continue;
        const ev = events.find(e => e.teams.every(x => ourId[x.espn] && g.teams.includes(ourId[x.espn])));
        if (!ev) continue;
        eventIds[g.id] = ev.id;
        const scores = Object.fromEntries(ev.teams.map(x => [ourId[x.espn], x.score]));
        const scored = ev.teams.every(x => x.score != null);
        if (ev.completed && scored && scores[g.teams[0]] !== scores[g.teams[1]]) {
          out.find(x => x.id === g.id).scores = scores;
          finals.push(g.id);
          changed = true;
        } else if (ev.state === 'in' && scored) {
          live[g.id] = { scores, detail: ev.detail, prob: winProb(ev.teams.map(x => ({ id: ourId[x.espn], home: x.home })), ev.homeWin) };
        }
      }
      if (!changed) break;
    }
    return { games: out, finals, live, eventIds };
  }

  /** { teamId: chance } from ESPN's home-team win chance, or null when ESPN has none. */
  function winProb(sides, homeWin) {
    if (homeWin == null || !(homeWin >= 0 && homeWin <= 1)) return null;
    const home = sides.find(x => x.home), away = sides.find(x => !x.home);
    if (!home || !away || !home.id || !away.id) return null;
    return { [home.id]: homeWin, [away.id]: 1 - homeWin };
  }

  /** Find a game's ESPN event id from the scoreboard for its date (both teams must be known). */
  async function findEvent(game, teams, fetchFn = fetch) {
    if (!game.kickoff || !game.teams[0] || !game.teams[1]) return null;
    const m = merge([Object.assign(clone(game), { teams: game.teams, scores: null })], teams,
      await fetchEvents([etDate(game.kickoff)], fetchFn));
    return m.eventIds[game.id] || null;
  }

  /** Seconds since kickoff for a play: 15-minute quarters, then 5-minute slots per overtime. */
  function clockSecs(v) {
    const m = /^(\d+):(\d{2})$/.exec(String(v || '').trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  }

  /**
   * One game's detail from ESPN: score, status, win-chance history and pregame prediction.
   * Win chances are { teamId: chance } so callers never deal with home/away.
   */
  async function fetchSummary(eventId, teams, fetchFn = fetch) {
    const r = await fetchFn(`${BASE}summary?event=${encodeURIComponent(eventId)}`);
    if (!r.ok) throw new Error(`ESPN game ${eventId}: HTTP ${r.status}`);
    const j = await r.json();
    const ourId = {};
    for (const t of teams) if (t.espn) ourId[String(t.espn)] = t.id;
    const c = j.header && j.header.competitions && j.header.competitions[0];
    if (!c) throw new Error(`ESPN game ${eventId}: no game header`);
    const sides = c.competitors.map(x => ({ id: ourId[String(x.team.id)], home: x.homeAway === 'home',
      score: x.score === '' || x.score == null ? null : Number(x.score) }));
    const home = sides.find(x => x.home), away = sides.find(x => !x.home);
    const t = c.status.type;

    // Map each play to its game time. Plays without a usable clock keep the previous time.
    const plays = [];
    for (const d of [...((j.drives && j.drives.previous) || []), ...(j.drives && j.drives.current ? [j.drives.current] : [])])
      for (const p of d.plays || []) plays.push(p);
    const byPlay = {};
    const otCount = {};
    for (const p of plays) { const per = p.period && p.period.number; if (per > 4) otCount[per] = (otCount[per] || 0) + 1; }
    const otSeen = {};
    for (const p of plays) {
      const per = p.period && p.period.number;
      let x = null;
      if (per >= 1 && per <= 4) { const cs = clockSecs(p.clock && p.clock.displayValue); if (cs != null) x = (per - 1) * 900 + (900 - cs); }
      else if (per > 4) { otSeen[per] = (otSeen[per] || 0) + 1; x = 3600 + (per - 5) * 300 + 300 * otSeen[per] / (otCount[per] + 1); }
      byPlay[p.id] = { x, period: per, clock: p.clock && p.clock.displayValue, text: p.text || '' };
    }
    const series = [];
    let lastX = 0;
    for (const w of j.winprobability || []) {
      if (typeof w.homeWinPercentage !== 'number') continue;
      const info = byPlay[w.playId] || {};
      const x = info.x != null ? Math.max(info.x, lastX) : lastX;
      lastX = x;
      series.push({ x, period: info.period || null, clock: info.clock || null, text: info.text || '',
        prob: { [home.id]: w.homeWinPercentage, [away.id]: 1 - w.homeWinPercentage } });
    }

    let predictor = null;
    const pr = j.predictor;
    if (pr && pr.homeTeam && pr.awayTeam) {
      const h = parseFloat(pr.homeTeam.gameProjection), a = parseFloat(pr.awayTeam.gameProjection);
      if (h >= 0 && a >= 0 && h + a > 0) predictor = { [home.id]: h / (h + a), [away.id]: a / (h + a) };
    }
    return {
      eventId: String(eventId), state: t.state, completed: !!t.completed, detail: t.shortDetail || t.detail || '',
      scores: { [home.id]: home.score, [away.id]: away.score }, teamIds: [home.id, away.id],
      series, predictor, fetchedAt: Date.now(),
    };
  }

  /** "If the current scores hold": every leading team wins its game. Tied games stay open. */
  function project(games, live) {
    const out = clone(games);
    for (const [id, l] of Object.entries(live)) {
      const v = Object.values(l.scores);
      if (v[0] !== v[1]) out.find(g => g.id === id).scores = l.scores;
    }
    return out;
  }

  return { etDate, watchList, fetchEvents, merge, project, winProb, findEvent, fetchSummary, clockSecs };
});
