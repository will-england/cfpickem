/* Live scores from ESPN's public scoreboard. Used by the site (every minute while games are on)
   and by tools/sync-scores.js (the scheduled GitHub Action that saves final scores). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./scoring.js'));
  else root.Live = factory(root.Scoring);
})(typeof self !== 'undefined' ? self : this, function (Scoring) {
  const URL = 'https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard';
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
        events.push({
          id: e.id, state: t.state, completed: !!t.completed, detail: t.shortDetail || t.detail || '',
          teams: c.competitors.map(x => ({ espn: String(x.team.id), score: x.score === '' || x.score == null ? null : Number(x.score) })),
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
    const finals = [];
    let live = {};
    for (let pass = 0; pass < 5; pass++) {
      let changed = false;
      live = {};
      for (const g of Scoring.resolveGames(out)) {
        if (g.complete || !g.teams[0] || !g.teams[1]) continue;
        const ev = events.find(e => e.teams.every(x => ourId[x.espn] && g.teams.includes(ourId[x.espn])));
        if (!ev) continue;
        const scores = Object.fromEntries(ev.teams.map(x => [ourId[x.espn], x.score]));
        const scored = ev.teams.every(x => x.score != null);
        if (ev.completed && scored && scores[g.teams[0]] !== scores[g.teams[1]]) {
          out.find(x => x.id === g.id).scores = scores;
          finals.push(g.id);
          changed = true;
        } else if (ev.state === 'in' && scored) {
          live[g.id] = { scores, detail: ev.detail };
        }
      }
      if (!changed) break;
    }
    return { games: out, finals, live };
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

  return { etDate, watchList, fetchEvents, merge, project };
});
