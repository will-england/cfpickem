/* CFPickem UI: loads data/*.json, renders hash-routed views. */
(function () {
  'use strict';

  const ROUND_NAMES = { R1: 'First Round', QF: 'Quarterfinals', SF: 'Semifinals', F: 'Championship' };
  const $app = document.getElementById('app');
  let D = null;   // { config, teams, games, entries, teamById, st }

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = n => '$' + (Math.round(n * 100) / 100).toLocaleString(undefined, { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
  const pts = n => (n % 1 ? n.toFixed(1) : String(n));
  const pct = n => (n * 100).toFixed(n < 0.1 ? 1 : 0) + '%';
  const ordinal = n => n + (['th', 'st', 'nd', 'rd'][(n % 100 - 20) % 10] || ['th', 'st', 'nd', 'rd'][n % 100] || 'th');
  const kickoffText = g => g.kickoff ? new Date(g.kickoff).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const playerHref = name => '#/player/' + encodeURIComponent(name);
  const locked = () => !D.config.lockTime || Date.now() >= new Date(D.config.lockTime).getTime();

  async function load() {
    const get = f => fetch('data/' + f, { cache: 'no-cache' }).then(r => {
      if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
      return r.json();
    });
    const [config, teams, games, entries, odds] = await Promise.all(
      ['config.json', 'teams.json', 'games.json', 'entries.json', 'odds.json'].map(get));
    const ratings = await fetch('data/ratings.json', { cache: 'no-cache' }).then(r => (r.ok ? r.json() : null)).catch(() => null);
    const baseGames = JSON.parse(JSON.stringify(games));   // official scores, before any live ESPN data
    const data = { config, teams, games, entries };
    const issues = Scoring.validate(data);
    // Before the lock, rosters stay secret: remember who has sent one in, then drop the picks.
    const submitted = new Set(entries.filter(e => e.teams.length).map(e => e.name));
    const hidden = !config.revealRosters && !(!config.lockTime || Date.now() >= new Date(config.lockTime).getTime());
    if (hidden) for (const e of entries) { e.teams = []; e.tiebreaker = null; }
    D = Object.assign(data, {
      teamById: Object.fromEntries(teams.map(t => [t.id, t])),
      st: Scoring.standings(data),
      issues, submitted, hidden,
      baseGames, live: {}, unofficial: [], proj: null, liveAt: null, liveSig: '', eventIds: {},
      spreadSd: (odds.pricing && odds.pricing.spreadSd) || 15, ratings,
    });
    if (locked()) for (const e of entries) if (!e.teams.length) D.issues.push(`${e.name}: no roster submitted and rosters are locked`);
    D.owners = {};
    for (const t of teams) D.owners[t.id] = [];
    for (const e of entries) for (const id of e.teams) if (D.owners[id]) D.owners[id].push(e.name);
  }

  // ---------- Live scores ----------
  // While a game is on (or finished but not yet saved), ask ESPN every minute. Finals count right
  // away, marked unofficial until they're saved to games.json. "Proj" = points if current scores hold.
  const liveData = games => ({ config: D.config, teams: D.teams, games, entries: D.entries });
  async function pollLive() {
    let watching = false;
    try {
      const watch = Live.watchList(D.baseGames);
      watching = watch.length > 0;
      if (watching) {
        const events = await Live.fetchEvents([...new Set(watch.map(g => Live.etDate(g.kickoff)))]);
        const m = Live.merge(D.baseGames, D.teams, events);
        await fillLiveProb(m);
        D.liveAt = new Date();
        Object.assign(D.eventIds, m.eventIds);
        const sig = JSON.stringify([m.finals, m.live]);
        if (sig !== D.liveSig) {
          D.liveSig = sig;
          D.live = m.live;
          D.unofficial = m.finals;
          D.games = m.games;
          D.st = Scoring.standings(liveData(m.games));
          D.proj = Object.keys(m.live).length ? Scoring.standings(liveData(Live.project(m.games, m.live))) : null;
        }
        if (!location.hash.startsWith('#/build')) render(true);
      }
    } catch (err) {
      console.warn('Live scores unavailable:', err);
    }
    setTimeout(pollLive, watching ? 60e3 : 5 * 60e3);
  }
  // ESPN's scoreboard sometimes leaves the live win chance out (between plays). Then use the last one
  // it gave (up to 3 minutes old), or else the latest play in the game's play-by-play.
  const probMemo = {};
  async function fillLiveProb(m) {
    const resolved = Scoring.resolveGames(m.games);
    for (const [gid, l] of Object.entries(m.live)) {
      if (l.prob) { probMemo[gid] = { prob: l.prob, at: Date.now() }; continue; }
      const memo = probMemo[gid];
      if (memo && Date.now() - memo.at < 3 * 60e3) { l.prob = memo.prob; continue; }
      try {
        const g = resolved.find(x => x.id === gid);
        const data = await Live.fetchSummary(m.eventIds[gid], D.teams);
        if (sameTeams(data, g) && data.series.length) {
          l.prob = data.series[data.series.length - 1].prob;
          probMemo[gid] = { prob: l.prob, at: Date.now() };
          Object.assign(summ[gid] || (summ[gid] = {}), { data, eventId: m.eventIds[gid], at: Date.now(), error: null });
        }
      } catch (err) {
        console.warn('Live win chance unavailable:', err);
      }
      if (!l.prob && memo) l.prob = memo.prob;
    }
  }
  const anyLive = () => Object.keys(D.live).length > 0 || D.unofficial.length > 0;
  const liveTime = () => D.liveAt ? D.liveAt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';

  function liveBox() {
    if (!anyLive()) return '';
    const byId = Object.fromEntries(D.st.resolved.map(g => [g.id, g]));
    const row = (g, scores, status, cls, prob) => {
      const [a, b] = g.teams;
      const lead = scores[a] === scores[b] ? null : scores[a] > scores[b] ? a : b;
      const side = id => `<span class="${lead === id ? 'lead' : ''}">${esc(D.teamById[id].name)} ${scores[id]}</span>`;
      const fav = prob ? (prob[a] >= prob[b] ? a : b) : null;
      const chance = fav ? ` · <span class="muted">${esc(D.teamById[fav].name)} ${pctPair(prob[fav])[0]} to win</span>` : '';
      return `<a class="live-game" href="#/game/${esc(g.id)}"><div>${side(a)} <span class="muted">–</span> ${side(b)}</div>
        <div class="live-status"><span class="${cls}">${esc(status)}</span>${chance}<span class="live-more">Details →</span></div></a>`;
    };
    let html = `<div class="live-box"><div class="live-head"><span class="live-dot"></span>Live from ESPN<span class="muted"> · updated ${liveTime()}</span></div>`;
    for (const [id, l] of Object.entries(D.live)) html += row(byId[id], l.scores, l.detail, 'live-clock', l.prob);
    for (const id of D.unofficial) html += row(byId[id], byId[id].scores, 'Final (unofficial)', 'muted');
    return html + '</div>';
  }

  function teamLabel(id, opts = {}) {
    const t = D.teamById[id];
    if (!t) return '<span class="tbd">TBD</span>';
    const elim = opts.strike && D.st.teamResults[id].eliminated;
    return `<span class="dot" style="background:${esc(t.color)}"></span>${opts.noSeed ? '' : `<span class="seed">${t.seed}</span>`}` +
      `<span class="${elim ? 'elim' : ''}">${esc(t.name)}</span>`;
  }

  // ---------- Views ----------

  function viewStandings() {
    const { config, st, entries } = D;
    const played = st.resolved.filter(g => g.complete).length;
    const submitted = D.submitted.size;

    let html = `<h1>${esc(config.title)} ${esc(config.season)}</h1>
      <div class="cards">
        <div class="card"><div class="label">Players</div><div class="value">${entries.length}</div>
          <div class="sub">${submitted} of ${entries.length} rosters in</div></div>
        <div class="card"><div class="label">Games played</div><div class="value">${played} / ${st.resolved.length}</div>
          <div class="sub">${nextGameText()}</div></div>
        <div class="card"><div class="label">Rosters</div><div class="value">${locked() ? 'Locked' : 'Open'}</div>
          <div class="sub">${config.lockTime ? (locked() ? 'Locked ' : 'Lock ') + new Date(config.lockTime).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : ''}</div></div>
      </div>`;

    if (!entries.length) {
      return html + `<div class="empty"><p><strong>No entries yet.</strong></p>
        <p class="muted">Build a roster of teams for $${config.salaryCap} or less, using the <a href="#/market">market prices</a>, and send it in before the lock.</p></div>`;
    }

    const anyPlayed = played > 0;
    const proj = D.proj && !D.hidden ? Object.fromEntries(D.proj.rows.map(r => [r.name, r.points])) : null;
    html += liveBox();
    html += `<div class="table-wrap"><table>
      <thead><tr><th></th><th>Player</th><th class="num">Pts</th>${proj ? '<th class="num" title="Points if the current scores hold">Proj</th>' : ''}<th class="num">Max</th>
      <th class="num">Teams alive</th></tr></thead><tbody>`;
    for (const r of st.rows) {
      const out = anyPlayed && r.bestRank > 1;
      html += `<tr class="${r.rank === 1 && anyPlayed ? 'leader' : ''}">
        <td class="rank">${r.rank}</td>
        <td class="player"><a href="${playerHref(r.name)}">${esc(r.name)}</a><span class="tags">
          ${out ? ' <span class="pill out" title="No remaining outcome gets them to 1st">can’t win</span>' : ''}
          ${!D.submitted.has(r.name) ? ' <span class="pill">pending</span>' : D.hidden ? ' <span class="pill" title="Roster hidden until the lock">in 🔒</span>' : ''}</span></td>
        <td class="num"><strong>${pts(r.points)}</strong></td>
        ${proj ? `<td class="num proj">${pts(proj[r.name])}</td>` : ''}
        <td class="num muted">${D.hidden ? '—' : pts(r.maxPossible)}</td>
        <td class="num">${D.hidden ? '—' : `${r.alive.length} / ${r.owned.length}`}</td>
      </tr>`;
    }
    html += `</tbody></table></div>
      <p class="muted" style="font-size:13px">${proj ? 'Proj = points if the current scores hold. ' : ''}Max = the most points still possible.
      ${st.finished ? `Tiebreaker: title game total was ${st.finalTotal}.` : 'Ties after the title game are broken by the closest guess at its total points.'}</p>`;
    return html;
  }

  function nextGameText() {
    const g = D.st.resolved.filter(x => !x.complete)
      .sort((x, y) => (x.kickoff || '9').localeCompare(y.kickoff || '9'))[0];
    if (!g) return 'Season complete';
    const teams = g.teams.map(id => D.teamById[id] ? D.teamById[id].name : 'TBD').join(' vs ');
    return `Next: ${esc(teams)}${g.kickoff ? ' · ' + kickoffText(g) : ''}`;
  }

  /** "Indiana / BYU winner" for an unfilled slot; falls back to the bowl or round for deeper slots. */
  function slotName(t) {
    if (!t || !t.winnerOf) return 'TBD';
    const src = D.st.resolved.find(x => x.id === t.winnerOf);
    if (!src) return 'TBD';
    if (src.teams[0] && src.teams[1]) return src.teams.map(id => D.teamById[id].name).join(' / ') + ' winner';
    const bowl = (src.label || '').split(' · ')[1];
    return (bowl || src.label || src.id) + ' winner';
  }

  function gameCard(g) {
    const slot = (id, i) => {
      const cls = g.complete ? (g.winner === id ? 'win' : 'lose') : '';
      const lv = D.live[g.id];
      const score = lv && id ? lv.scores[id] : g.scores && id && g.scores[id] != null ? g.scores[id] : '';
      const bonus = g.complete && g.winner === id && Scoring.isUnderdogWin(g, id);
      return `<div class="slot ${cls}"><span class="name">${id ? teamLabel(id) : '<span class="tbd">' + esc(slotName(g._raw.teams[i])) + '</span>'}</span>
        ${bonus ? '<span class="pill bonus" title="Underdog win: +' + pct(D.config.underdogBonusPct) + ' bonus">dog</span>' : ''}
        <span class="score">${score}</span></div>`;
    };
    let line = 'No line yet';
    if (g.favorite && g.spread > 0) line = `${esc(D.teamById[g.favorite]?.name || g.favorite)} −${g.spread}`;
    else if (g.spread === 0) line = 'Pick’em';
    const who = g.teams.filter(Boolean).map(id => {
      const o = D.owners[id] || [];
      return o.length ? `<div>${esc(D.teamById[id].name)}: ${o.map(esc).join(', ')}</div>` : '';
    }).join('');
    const ptsLabel = `${pts(D.config.roundPoints[g.round])} pts`;
    const bowl = (g.label || '').split(' · ')[1];
    return `${bowl ? `<div class="bowl" title="${esc(g.venue || '')}">${esc(bowl)}</div>` : ''}<div class="game" id="${esc(g.id)}">
      ${slot(g.teams[0], 0)}${slot(g.teams[1], 1)}
      <div class="meta"><span>${line}</span><span>${ptsLabel}</span></div>
      <div class="meta when">${D.live[g.id] ? `<span class="live-clock"><span class="live-dot"></span>${esc(D.live[g.id].detail)}${liveChance(g)}</span>`
        : D.unofficial.includes(g.id) ? '<span>Final (unofficial)</span>' : `<span>${esc(kickoffText(g))}</span>`}<span>${esc(g.tv || '')}</span></div>
      ${who ? `<div class="owners">${who}</div>` : ''}
      ${g.teams[0] && g.teams[1] ? `<a class="game-link" href="#/game/${esc(g.id)}">Win chances &amp; points →</a>` : ''}
    </div>`;
  }

  const ROUND_SHORT = { R1: '1st Rd', QF: 'QF', SF: 'SF', F: 'Final' };

  function viewBracket() {
    // Round tabs only show on phones, where the bracket swipes sideways one round at a time.
    let html = `<h1>Bracket</h1>
      <div class="round-tabs" role="tablist">${Scoring.ROUND_ORDER.map((rd, i) =>
        `<button type="button" role="tab" data-round="${i}">${ROUND_SHORT[rd]}</button>`).join('')}</div>
      <div class="bracket">`;
    for (const rd of Scoring.ROUND_ORDER) {
      const games = D.st.resolved.filter(g => g.round === rd);
      html += `<section class="round"><h2>${ROUND_NAMES[rd]}</h2><div class="games">${games.map(g => `<div class="game-wrap">${gameCard(g)}</div>`).join("")}</div></section>`;
    }
    html += `</div><p class="muted" style="font-size:13px">Seeds 1–4 have first-round byes. <span class="pill bonus">dog</span> = the underdog won outright and earned the +${pct(D.config.underdogBonusPct)} bonus.</p>`;
    return html;
  }

  // Market sort state: dir 1 = ascending, -1 = descending. Each column's first click uses its natural direction.
  const MARKET_COLS = [
    { key: 'seed', label: 'Seed', cls: 'num', dir: 1, get: t => t.seed },
    { key: 'name', label: 'Team', dir: 1, get: t => t.name },
    { key: 'price', label: 'Price', cls: 'num', dir: -1, get: t => t.price },
    { key: 'odds', label: '<span class="hide-sm">Title </span>Odds', cls: 'num', dir: -1, get: t => t.titleProb },
    { key: 'proj', label: 'Exp<span class="hide-sm"> pts</span>', cls: 'num', dir: -1, get: t => t.expPoints || 0 },
    { key: 'owners', label: 'Own<span class="hide-sm">ers</span>', cls: 'num', dir: -1, get: t => D.owners[t.id].length },
    { key: 'pts', label: 'Pts', cls: 'num', dir: -1, get: t => D.st.teamResults[t.id].points },
    { key: 'value', label: 'Pts / $', cls: 'num hide-sm', dir: -1, get: t => D.st.teamResults[t.id].points / t.price },
  ];
  let marketSort = { key: 'price', dir: -1 };

  function setMarketSort(key) {
    const c = MARKET_COLS.find(x => x.key === key);
    if (!c) return;
    marketSort = marketSort.key === key ? { key, dir: -marketSort.dir } : { key, dir: c.dir };
    $app.innerHTML = viewMarket();
  }
  $app.addEventListener('click', e => {
    const th = e.target.closest('th[data-sort]');
    if (th) setMarketSort(th.dataset.sort);
  });
  $app.addEventListener('keydown', e => {
    const th = e.target.closest('th[data-sort]');
    if (th && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setMarketSort(th.dataset.sort); }
  });

  // Who owns what: one row per team, one column per player.
  function viewPicks() {
    const { teams, entries, st } = D;
    let html = '<h1>Picks</h1>';
    if (D.hidden) return html + '<p class="muted">Rosters stay hidden until the lock.</p>';
    const players = entries.filter(e => e.teams.length);
    if (!players.length) return html + '<p class="muted">No rosters yet.</p>';
    const rows = teams.slice().sort((a, b) =>
      D.owners[b.id].length - D.owners[a.id].length || b.price - a.price);
    html += `<p class="muted">Who owns each team. Most popular first; eliminated teams are struck through.</p>
      <div class="table-wrap picks-wrap"><table class="picks-grid">
      <thead><tr><th>Team</th>${players.map(p => `<th class="pc"><a href="${playerHref(p.name)}">${esc(p.name)}</a></th>`).join('')}<th class="num">#</th></tr></thead><tbody>`;
    for (const t of rows) {
      const out = st.teamResults[t.id].eliminated;
      html += `<tr class="${out ? 'out' : ''}"><td class="team">${teamLabel(t.id, { strike: true, noSeed: true })}</td>` +
        players.map(p => `<td class="pc">${p.teams.includes(t.id) ? `<span class="own" title="${esc(p.name)}"></span>` : ''}</td>`).join('') +
        `<td class="num muted">${D.owners[t.id].length}</td></tr>`;
    }
    return html + '</tbody></table></div>';
  }

  function viewMarket() {
    const { teams, config, entries, st } = D;
    const anyEstimate = teams.some(t => /estimate/i.test(t.oddsSource || ''));
    const col = MARKET_COLS.find(c => c.key === marketSort.key) || MARKET_COLS[2];
    const sorted = teams.slice().sort((a, b) => {
      const va = col.get(a), vb = col.get(b);
      const cmp = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
      return cmp * marketSort.dir || a.seed - b.seed;
    });
    const head = MARKET_COLS.map(c => {
      const on = c.key === marketSort.key;
      const arrow = on ? (marketSort.dir > 0 ? ' ▲' : ' ▼') : '';
      return `<th class="sortable ${c.cls || ''} ${on ? 'sorted' : ''}" data-sort="${c.key}" tabindex="0"
        aria-sort="${on ? (marketSort.dir > 0 ? 'ascending' : 'descending') : 'none'}">${c.label}${arrow}</th>`;
    }).join('');
    let html = `<h1>Team market</h1>
      <p class="muted">Budget: <strong>${money(config.salaryCap)}</strong>. Buy any set of teams that fits. Prices are based on each team's expected points (<a href="#/rules">how</a>). Click a column to sort.</p>
      <div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>`;
    for (const t of sorted) {
      const tr = st.teamResults[t.id];
      const o = D.owners[t.id];
      const est = /estimate/i.test(t.oddsSource || '');
      html += `<tr>
        <td class="num muted">${t.seed}</td>
        <td class="team">${teamLabel(t.id, { strike: true, noSeed: true })}${tr.eliminated ? ' <span class="pill out">out</span>' : ''}</td>
        <td class="num"><strong>${money(t.price)}</strong></td>
        <td class="num" title="${esc(t.oddsSource || '')}">${pct(t.titleProb)}${est ? ' <span class="pill est" title="Estimated, not from a sportsbook">est</span>' : ''}</td>
        <td class="num" title="Expected points over the whole playoff">${t.expPoints != null ? t.expPoints.toFixed(1) : '—'}</td>
        <td class="num" title="${esc(o.join(', '))}">${D.hidden ? '🔒' : o.length}${entries.length && !D.hidden ? ` <span class="muted hide-sm">(${Math.round(o.length / entries.length * 100)}%)</span>` : ''}</td>
        <td class="num">${pts(tr.points)}</td>
        <td class="num hide-sm muted">${(tr.points / t.price).toFixed(2)}</td>
      </tr>`;
    }
    html += '</tbody></table></div>';
    if (anyEstimate) html += `<p class="muted" style="font-size:13px"><span class="pill est">est</span> Odds estimated because no sportsbook line was found. The commissioner will confirm them before the lock.</p>`;
    return html;
  }

  function viewPlayer(name) {
    const r = D.st.rows.find(x => x.name === name);
    if (!r) return `<h1>Not found</h1><p><a href="#/">Back to standings</a></p>`;
    const cap = D.config.salaryCap;
    let html = `<p><a href="#/" class="muted">← Standings</a></p>
      <h1>${esc(r.name)}</h1>
      <div class="cards four">
        <div class="card"><div class="label">Rank</div><div class="value">${ordinal(r.rank)}</div><div class="sub">of ${D.st.rows.length}</div></div>
        <div class="card"><div class="label">Points</div><div class="value">${pts(r.points)}</div><div class="sub">max ${pts(r.maxPossible)}</div></div>
        <div class="card"><div class="label">Spent</div><div class="value">${D.hidden ? '🔒' : money(r.spent)}</div><div class="sub">${D.hidden ? 'hidden until lock' : money(cap - r.spent) + ' left over'}</div></div>
        <div class="card"><div class="label">Tiebreaker</div><div class="value">${locked() ? esc(r.entry.tiebreaker ?? '—') : '🔒'}</div><div class="sub">title game total</div></div>
      </div>
      <h2>Roster</h2><div class="roster">`;
    const owned = r.owned.slice().sort((a, b) => D.teamById[b].price - D.teamById[a].price);
    for (const id of owned) {
      const t = D.teamById[id];
      const tr = D.st.teamResults[id];
      const wins = tr.wins.map(w => `${w.round} +${pts(w.points)}${w.underdog ? ' 🐶' : ''}`).join(', ');
      html += `<div class="card" style="--c:${esc(t.color)}">
        <div class="label">${money(t.price)} · ${tr.eliminated ? '<span style="color:var(--bad)">eliminated</span>' : 'alive'}</div>
        <div class="value">${teamLabel(id, { strike: true })}</div>
        <div class="sub">${pts(tr.points)} pts${wins ? ' — ' + wins : ''}</div>
      </div>`;
    }
    if (!owned.length) html += `<p class="muted">${D.hidden && D.submitted.has(r.name) ? 'Roster is in. Picks stay hidden until rosters lock.' : 'Roster not submitted yet.'}</p>`;
    return html + '</div>';
  }

  // ---------- Game page: win chances and expected points ----------
  const summ = {};   // gameId -> { data, eventId, at, loading, error }

  function normCdf(x) {   // Abramowitz-Stegun, same as tools/price.js
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const d = 0.3989423 * Math.exp(-x * x / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return x > 0 ? 1 - p : p;
  }

  /** Two chances as whole percents that add to 100, with ">99%" / "<1%" while a game is still open. */
  function pctPair(p) {
    if (p >= 1) return ['100%', '0%'];
    if (p <= 0) return ['0%', '100%'];
    if (p > 0.99) return ['>99%', '<1%'];
    if (p < 0.01) return ['<1%', '>99%'];
    const a = Math.round(p * 100);
    return [a + '%', (100 - a) + '%'];
  }

  function liveChance(g) {
    const l = D.live[g.id];
    if (!l || !l.prob) return '';
    const fav = l.prob[g.teams[0]] >= l.prob[g.teams[1]] ? g.teams[0] : g.teams[1];
    return ` · ${esc(D.teamById[fav].name)} ${pctPair(l.prob[fav])[0]}`;
  }

  const currentGameId = () => {
    const m = /^#\/game\/(.+)$/.exec(location.hash);
    return m ? decodeURIComponent(m[1]) : null;
  };
  const sameTeams = (data, g) => data && g.teams[0] && g.teams[1] &&
    data.teamIds.length === 2 && g.teams.every(t => data.teamIds.includes(t));

  /** Live games refresh every 30 seconds; anything else every 10 minutes; a saved final never again. */
  function maybeLoadSummary(id) {
    const g = D.st.resolved.find(x => x.id === id);
    if (!g || !g.teams[0] || !g.teams[1]) return;
    const s = summ[id];
    if (s && s.loading) return;
    if (s && s.at) {
      const age = Date.now() - s.at;
      if (g.complete && s.data && s.data.state === 'post') return;
      const on = !g.complete && g.kickoff && Date.now() >= new Date(g.kickoff).getTime() - 30 * 60e3;
      if (age < (on ? 30e3 : 10 * 60e3)) return;
    }
    loadSummary(id, g);
  }

  async function loadSummary(id, g) {
    const s = summ[id] || (summ[id] = {});
    s.loading = true;
    try {
      const ev = s.eventId || D.eventIds[id] || await Live.findEvent(g, D.teams);
      if (!ev) throw new Error('ESPN doesn’t list this game yet.');
      const data = await Live.fetchSummary(ev, D.teams);
      if (!sameTeams(data, g)) throw new Error('ESPN’s game doesn’t match this matchup.');
      s.eventId = ev;
      s.data = data;
      s.error = null;
    } catch (err) {
      s.error = err.message || String(err);
      console.warn('Game detail unavailable:', err);
    } finally {
      s.loading = false;
      s.at = Date.now();
    }
    if (currentGameId() === id) render(true);
  }

  /** The chart follows the line favorite (or the top-listed team when there's no line). */
  const chartTeams = g => (g.favorite && g.teams.includes(g.favorite)
    ? [g.favorite, g.teams.find(t => t !== g.favorite)] : [g.teams[0], g.teams[1]]);

  /** Win chance for each team, and where it came from. Null when there's nothing to go on. */
  function gameProb(g, s) {
    const [a, b] = g.teams;
    if (g.complete) return { p: { [g.winner]: 1, [g.loser]: 0 }, src: 'Final' };
    if (s && s.state !== 'pre' && s.series.length) return { p: s.series[s.series.length - 1].prob, src: 'ESPN live win probability' };
    if (D.live[g.id] && D.live[g.id].prob) return { p: D.live[g.id].prob, src: 'ESPN live win probability' };
    if (s && s.predictor) return { p: s.predictor, src: 'ESPN Matchup Predictor (pregame)' };
    if (g.favorite && g.spread > 0) {
      const pf = normCdf(g.spread / D.spreadSd), dog = g.favorite === a ? b : a;
      return { p: { [g.favorite]: pf, [dog]: 1 - pf }, src: `From the line (${D.teamById[g.favorite].name} −${g.spread})` };
    }
    if (g.spread === 0) return { p: { [a]: 0.5, [b]: 0.5 }, src: 'Pick’em line' };
    return null;
  }

  function viewGame(id) {
    const g = D.st.resolved.find(x => x.id === id);
    const back = '<p><a href="#/bracket" class="muted">← Bracket</a></p>';
    if (!g) return back + '<h1>Game not found</h1>';
    const bowl = (g.label || '').split(' · ')[1];
    let html = back + `<h1>${esc(bowl || g.label)}</h1>
      <p class="muted game-sub">${esc(bowl ? ROUND_NAMES[g.round] : '')}${bowl ? ' · ' : ''}${esc(g.venue || '')}${g.tv ? ' · ' + esc(g.tv) : ''}</p>`;
    const [a, b] = g.teams;
    if (!a || !b) {
      return html + `<p class="muted">Matchup not set yet: ${g.teams.map((t, i) => t ? esc(D.teamById[t].name) : esc(slotName(g._raw.teams[i]))).join(' vs ')}.</p>`;
    }

    const ss = summ[id] || {};
    const s = sameTeams(ss.data, g) ? ss.data : null;
    const lv = D.live[id];

    // Score and status
    let scores = null, status, live = false;
    if (g.complete) { scores = g.scores; status = D.unofficial.includes(id) ? 'Final (unofficial)' : 'Final'; }
    else if (s && s.state === 'in') { scores = s.scores; status = s.detail; live = true; }
    else if (lv) { scores = lv.scores; status = lv.detail; live = true; }
    else if (s && s.state === 'post') { scores = s.scores; status = 'Final (being confirmed)'; }
    else status = kickoffText(g) || 'Time TBA';

    const prob = gameProb(g, s);
    const hasLine = !!g.favorite || g.spread === 0;
    const base = D.config.roundPoints[g.round];
    // With no line yet, the team with the lower win chance is treated as the likely underdog (an estimate).
    const estDog = t => !hasLine && !!prob && prob.p[t] < 0.5;
    const isDog = t => Scoring.isUnderdogWin(g, t) || estDog(t);
    const winPts = t => Scoring.winPoints(g.round, isDog(t), D.config);
    const line = g.favorite && g.spread > 0 ? `${D.teamById[g.favorite].name} −${g.spread}` : g.spread === 0 ? 'Pick’em' : 'No line yet';
    const pa = prob ? pctPair(prob.p[a]) : null;

    html += `<div class="game-board">
      ${[a, b].map((t, i) => {
        const lead = scores && scores[a] != null && scores[a] !== scores[b] && (scores[t] > scores[t === a ? b : a]);
        return `<div class="gb-team ${g.complete ? (g.winner === t ? 'win' : 'lose') : ''}">
          <div class="gb-name">${teamLabel(t)}</div>
          <div class="gb-score ${lead ? 'lead' : ''}">${scores && scores[t] != null ? scores[t] : ''}</div>
          <div class="gb-pct">${pa ? pa[i] : '—'}</div>
        </div>`;
      }).join('')}
      ${prob ? `<div class="gb-bar" role="img" aria-label="${esc(D.teamById[a].name)} ${pa[0]}, ${esc(D.teamById[b].name)} ${pa[1]}">
        <span style="flex-grow:${prob.p[a]};background:${esc(D.teamById[a].color)}"></span><span style="flex-grow:${prob.p[b]};background:${esc(D.teamById[b].color)}"></span></div>` : ''}
      <div class="gb-meta">
        <span class="${live ? 'live-clock' : ''}">${live ? '<span class="live-dot"></span>' : ''}${esc(status)}</span>
        <span class="muted">${esc(line)} · ${pts(base)} pts${hasLine ? '' : ' (+' + pct(D.config.underdogBonusPct) + ' if the underdog wins)'}</span>
      </div>
      <div class="gb-src muted">Win chance: ${prob ? esc(prob.src) : 'not available yet'}${ss.loading && !s ? ' · loading ESPN…' : ''}${ss.error ? ' · ESPN: ' + esc(ss.error) : ''}</div>
    </div>`;

    // Win probability chart (drawn after render, at the container's real width)
    const series = s && s.series.length ? s.series : null;
    html += `<h2>Win probability</h2>`;
    if (series) {
      const [ca, cb] = chartTeams(g);
      html += `<div class="wp-card"><div class="wp-title">${esc(D.teamById[ca].name)} chance to win${live ? ', live' : ''}</div>
        <div id="wp-chart" class="wp-chart"></div>
        ${wpTable(series, ca, cb)}</div>`;
    } else {
      const started = g.complete || live || (s && s.state !== 'pre') || (g.kickoff && Date.now() >= new Date(g.kickoff).getTime());
      let msg;
      if (!s && (ss.loading || !ss.at)) msg = 'Loading play-by-play from ESPN…';
      else if (!started) msg = 'The chart starts at kickoff.';
      else if (!s) msg = 'Couldn’t load play-by-play from ESPN. It will try again shortly.';
      else msg = 'ESPN has no play-by-play win chances for this game yet.';
      html += `<p class="muted">${msg}</p>`;
    }

    // Expected points: teams, then players
    const note = hasLine ? '' : `<p class="muted small">No line yet. Until there is one, the team with the lower win chance is counted as the likely underdog (${pts(base * (1 + D.config.underdogBonusPct))} pts instead of ${pts(base)}), marked <span class="pill bonus">dog?</span>. Final scoring uses the real line.</p>`;
    html += `<h2>Points at stake</h2>${note}<div class="table-wrap"><table class="gp-table">
      <thead><tr><th>Team</th><th class="num">Win</th><th class="num">Pts if win</th><th class="num">Expected</th></tr></thead><tbody>`;
    [a, b].forEach((t, i) => {
      const w = winPts(t), dog = isDog(t);
      html += `<tr><td class="team">${teamLabel(t, { noSeed: true })}</td>
        <td class="num">${pa ? pa[i] : '—'}</td>
        <td class="num">${pts(w)}${dog ? ` <span class="pill bonus" title="${estDog(t) ? 'Likely underdog (no line yet)' : 'Underdog on the line'}: +${pct(D.config.underdogBonusPct)}">${estDog(t) ? 'dog?' : 'dog'}</span>` : ''}</td>
        <td class="num">${prob ? (prob.p[t] * w).toFixed(1) : '—'}</td></tr>`;
    });
    html += '</tbody></table></div>';

    const stake = D.hidden ? [] : D.entries.filter(e => e.teams.includes(a) || e.teams.includes(b)).map(e => {
      const ifWin = t => (e.teams.includes(t) ? winPts(t) : 0);
      return { name: e.name, owns: [a, b].filter(t => e.teams.includes(t)), ifA: ifWin(a), ifB: ifWin(b),
        exp: prob ? prob.p[a] * ifWin(a) + prob.p[b] * ifWin(b) : null };
    }).sort((x, y) => (y.exp ?? 0) - (x.exp ?? 0) || x.name.localeCompare(y.name));
    const none = D.hidden ? [] : D.entries.filter(e => e.teams.length && !e.teams.includes(a) && !e.teams.includes(b)).map(e => e.name);

    html += `<h2>Players</h2>`;
    if (D.hidden) html += '<p class="muted">Rosters stay hidden until the lock.</p>';
    else if (!stake.length) html += '<p class="muted">Nobody owns either team.</p>';
    else {
      const short = t => esc(D.teamById[t].name);
      html += `<div class="table-wrap"><table class="gp-table">
        <thead><tr><th>Player</th><th class="num">If ${short(a)}</th><th class="num">If ${short(b)}</th><th class="num">Expected</th></tr></thead><tbody>`;
      for (const r of stake) {
        html += `<tr><td class="player"><a href="${playerHref(r.name)}">${esc(r.name)}</a>
          <div class="muted small">${r.owns.map(short).join(' + ')}</div></td>
          <td class="num ${g.complete && g.winner === a ? 'strong' : ''}">${pts(r.ifA)}</td>
          <td class="num ${g.complete && g.winner === b ? 'strong' : ''}">${pts(r.ifB)}</td>
          <td class="num"><strong>${r.exp == null ? '—' : r.exp.toFixed(1)}</strong></td></tr>`;
      }
      html += '</tbody></table></div>';
    }
    if (none.length) html += `<p class="muted small">No stake in this game: ${none.map(esc).join(', ')}.</p>`;
    html += `<p class="muted small">Expected = each outcome's points times its win chance, for this game only. ${g.complete ? 'The game is over, so it equals the points earned.' : ''}</p>`;
    return html;
  }

  /** Win chance at the end of each quarter, as the chart's table view. */
  function wpTable(series, a, b) {
    const rows = [];
    for (let q = 1; q <= 4; q++) {
      const pts_ = series.filter(p => p.period === q);
      if (pts_.length) rows.push([`End of Q${q}`, pts_[pts_.length - 1]]);
    }
    const ot = series.filter(p => p.period > 4);
    if (ot.length) rows.push(['Overtime', ot[ot.length - 1]]);
    if (!rows.length) return '';
    return `<details class="wp-table"><summary>Show as table</summary><table><thead><tr><th></th>
      <th class="num">${esc(D.teamById[a].name)}</th><th class="num">${esc(D.teamById[b].name)}</th></tr></thead><tbody>
      ${rows.map(([label, p]) => { const pp = pctPair(p.prob[a]); return `<tr><td>${label}</td><td class="num">${pp[0]}</td><td class="num">${pp[1]}</td></tr>`; }).join('')}
      </tbody></table></details>`;
  }

  /** SVG line of team A's chance over game time, with a crosshair tooltip (mouse, touch and arrow keys). */
  function drawWinChart() {
    const box = document.getElementById('wp-chart');
    const id = currentGameId();
    const g = id && D.st.resolved.find(x => x.id === id);
    const s = g && summ[id] && sameTeams(summ[id].data, g) ? summ[id].data : null;
    if (!box || !s || !s.series.length) return;
    const series = s.series, [a, b] = chartTeams(g);
    const NS = 'http://www.w3.org/2000/svg';
    const W = Math.max(280, box.clientWidth), H = 220, m = { l: 40, r: 44, t: 10, b: 26 };
    const xMax = Math.max(3600, series[series.length - 1].x);
    const X = x => m.l + (x / xMax) * (W - m.l - m.r), Y = p => m.t + (1 - p) * (H - m.t - m.b);
    const el = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.appendChild(e); return e; };

    box.textContent = '';
    const svg = el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'wp-svg', tabindex: '0', role: 'img',
      'aria-label': `${D.teamById[a].name} win probability over the game. Use left and right arrow keys to step through plays.` }, box);
    // Grid: 0/50/100% and quarter lines
    for (const p of [0, 0.5, 1]) {
      el('line', { x1: m.l, x2: W - m.r, y1: Y(p), y2: Y(p), class: p === 0.5 ? 'wp-mid' : 'wp-grid' }, svg);
      el('text', { x: m.l - 6, y: Y(p) + 4, 'text-anchor': 'end', class: 'wp-axis' }, svg).textContent = Math.round(p * 100) + '%';
    }
    for (let q = 1; q <= 4; q++) {
      if (q > 1) el('line', { x1: X((q - 1) * 900), x2: X((q - 1) * 900), y1: m.t, y2: H - m.b, class: 'wp-grid' }, svg);
      el('text', { x: X((q - 0.5) * 900), y: H - 8, 'text-anchor': 'middle', class: 'wp-axis' }, svg).textContent = 'Q' + q;
    }
    if (xMax > 3600) {
      el('line', { x1: X(3600), x2: X(3600), y1: m.t, y2: H - m.b, class: 'wp-grid' }, svg);
      el('text', { x: X((3600 + xMax) / 2), y: H - 8, 'text-anchor': 'middle', class: 'wp-axis' }, svg).textContent = 'OT';
    }
    // The line
    el('path', { d: series.map((p, i) => `${i ? 'L' : 'M'}${X(p.x).toFixed(1)},${Y(p.prob[a]).toFixed(1)}`).join(''), class: 'wp-line' }, svg);
    const last = series[series.length - 1];
    el('circle', { cx: X(last.x), cy: Y(last.prob[a]), r: 4, class: 'wp-end' }, svg);
    el('text', { x: X(last.x) + 7, y: Y(last.prob[a]) + 4, class: 'wp-endlabel' }, svg).textContent = pctPair(last.prob[a])[0];

    // Hover layer
    const cross = el('line', { y1: m.t, y2: H - m.b, class: 'wp-cross', visibility: 'hidden' }, svg);
    const dot = el('circle', { r: 4, class: 'wp-end', visibility: 'hidden' }, svg);
    const tip = document.createElement('div');
    tip.className = 'wp-tip';
    tip.hidden = true;
    box.appendChild(tip);
    const nearest = px => {
      const x = ((px - m.l) / (W - m.l - m.r)) * xMax;
      let lo = 0, hi = series.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (series[mid].x < x) lo = mid + 1; else hi = mid; }
      if (lo > 0 && Math.abs(series[lo - 1].x - x) <= Math.abs(series[lo].x - x)) lo--;
      while (lo + 1 < series.length && series[lo + 1].x === series[lo].x) lo++;   // last play at that moment
      return lo;
    };
    let cur = series.length - 1;
    const show = i => {
      cur = i;
      const p = series[i], cx = X(p.x), cy = Y(p.prob[a]);
      for (const n of [cross]) { n.setAttribute('x1', cx); n.setAttribute('x2', cx); n.setAttribute('visibility', 'visible'); }
      dot.setAttribute('cx', cx); dot.setAttribute('cy', cy); dot.setAttribute('visibility', 'visible');
      const pp = pctPair(p.prob[a]);
      tip.textContent = '';
      const when = p.period ? (p.period > 4 ? 'OT' : 'Q' + p.period) + (p.clock && p.period <= 4 ? ' ' + p.clock : '') : 'Kickoff';
      const add = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; tip.appendChild(d); return d; };
      add('wp-tip-when', when);
      add('wp-tip-row', `${pp[0]}  ${D.teamById[a].name}`);
      add('wp-tip-row', `${pp[1]}  ${D.teamById[b].name}`);
      if (p.text) add('wp-tip-play', p.text.length > 140 ? p.text.slice(0, 137) + '…' : p.text);
      tip.hidden = false;
      const tw = tip.offsetWidth;
      tip.style.left = Math.min(Math.max(0, cx - tw / 2), W - tw) + 'px';
      tip.style.top = (H + 4) + 'px';
    };
    const hide = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.hidden = true; };
    const pointer = e => { const r = svg.getBoundingClientRect(); show(nearest(e.clientX - r.left)); };
    svg.addEventListener('pointermove', pointer);
    svg.addEventListener('pointerdown', pointer);
    svg.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') hide(); });
    svg.addEventListener('focus', () => show(cur));
    svg.addEventListener('blur', hide);
    svg.addEventListener('keydown', e => {
      if (e.key === 'ArrowLeft') { show(Math.max(0, cur - 1)); e.preventDefault(); }
      else if (e.key === 'ArrowRight') { show(Math.min(series.length - 1, cur + 1)); e.preventDefault(); }
      else if (e.key === 'Escape') { hide(); svg.blur(); }
    });
  }

  // ---------- What-if: pick winners, see who wins the pool ----------
  const WHATIF_KEY = 'cfpickem-whatif-v1';
  let wiPicks = null;
  function loadWhatIf() {
    if (wiPicks) return;
    try { wiPicks = JSON.parse(localStorage.getItem(WHATIF_KEY) || '{}') || {}; } catch { wiPicks = {}; }
    wiPicks = Sim.prune(D.st.resolved, wiPicks);
  }
  function saveWhatIf() { try { localStorage.setItem(WHATIF_KEY, JSON.stringify(wiPicks)); } catch { /* private mode */ } }

  /** Every outcome consistent with the picks: per-player expected points, range, chance of 1st; per-game win chances. */
  function whatIfResult(picks) {
    const resolved = D.st.resolved;
    const R = D.ratings.ratings, sd = D.ratings.spreadSd || D.spreadSd;
    const live = {};
    for (const [id, l] of Object.entries(D.live)) if (l.prob) live[id] = l.prob;
    const players = D.entries.filter(e => e.teams.length);
    const now = Object.fromEntries(D.st.rows.map(r => [r.name, r.points]));
    const stats = Object.fromEntries(players.map(e => [e.name, { exp: 0, first: 0, outright: 0, min: Infinity, max: -Infinity }]));
    const gameWin = {};
    let chance = 0;
    Sim.enumerate({ resolved, config: D.config, ratings: R, sd, picks, live }, (w, full, teamPts, winners) => {
      chance += full;
      const tot = {};
      for (const e of players) tot[e.name] = now[e.name] + e.teams.reduce((s, t) => s + (teamPts[t] || 0), 0);
      const top = Math.max(...Object.values(tot));
      const leaders = players.filter(e => tot[e.name] === top);
      for (const e of players) {
        const s = stats[e.name], v = tot[e.name];
        s.exp += w * v; s.min = Math.min(s.min, v); s.max = Math.max(s.max, v);
        if (v === top) { s.first += w / leaders.length; if (leaders.length === 1) s.outright += w; }
      }
      for (const [gid, t] of Object.entries(winners)) {
        const gw = gameWin[gid] || (gameWin[gid] = {});
        gw[t] = (gw[t] || 0) + w;
      }
    });
    return { stats, gameWin, chance, now };
  }

  function viewWhatIf() {
    let html = '<h1>What-if</h1>';
    if (D.hidden) return html + '<p class="muted">Rosters stay hidden until the lock.</p>';
    if (!D.ratings) return html + '<p class="muted">Projections aren’t set up yet.</p>';
    const resolved = D.st.resolved;
    const remaining = resolved.filter(g => !g.complete);
    if (!remaining.length) return html + '<p class="muted">Every game is final. See the <a href="#/">standings</a>.</p>';
    loadWhatIf();
    wiPicks = Sim.prune(resolved, wiPicks);   // a game may have finished since
    const possible = Sim.possibleTeams(resolved, wiPicks);
    const missing = [...new Set(remaining.flatMap(g => possible[g.id].flat()))].filter(t => t && D.ratings.ratings[t] == null);
    const res = whatIfResult(wiPicks);
    const picked = remaining.filter(g => wiPicks[g.id]).length;
    const allPicked = picked === remaining.length;

    html += `<p class="muted">Tap a winner for any game left. Games you leave open use projected odds. Picking a team deep in the bracket also picks its earlier wins.</p>
      <div class="wi-bar">
        <div><strong>${picked} of ${remaining.length}</strong> games picked${picked ? ` · chance this happens: <strong>${pctSmall(res.chance)}</strong>` : ''}</div>
        <button type="button" class="btn ghost" id="wi-reset" ${picked ? '' : 'disabled'}>Clear picks</button>
      </div>`;
    if (missing.length) html += `<p class="lockmsg">No rating yet for ${missing.map(t => esc(D.teamById[t].name)).join(', ')}, so their projected games are treated as coin flips.</p>`;

    // Standings under these picks
    const rows = Object.entries(res.stats).map(([name, s]) => ({ name, ...s })).sort((a, b) => b.first - a.first || b.exp - a.exp || a.name.localeCompare(b.name));
    html += `<div class="table-wrap"><table class="wi-table">
      <thead><tr><th>Player</th><th class="num">Now</th><th class="num">${allPicked ? 'Final' : 'Expected'}</th>${allPicked ? '' : '<th class="num hide-sm">Range</th>'}<th class="wi-win">${allPicked ? 'Result' : 'Chance of 1st'}</th></tr></thead><tbody>`;
    for (const r of rows) {
      const result = allPicked ? (r.first === 1 ? '<strong>1st</strong>' : r.first > 0 ? `<strong>Tied 1st</strong> <span class="muted">(tiebreaker)</span>` : '—') :
        `<span class="wi-pbar"><span style="width:${(r.first * 100).toFixed(1)}%"></span></span><span class="wi-pct">${pctSmall(r.first)}</span>`;
      html += `<tr><td class="player"><a href="${playerHref(r.name)}">${esc(r.name)}</a></td>
        <td class="num muted">${pts(res.now[r.name])}</td>
        <td class="num"><strong>${allPicked ? pts(r.max) : r.exp.toFixed(1)}</strong></td>
        ${allPicked ? '' : `<td class="num hide-sm muted">${pts(r.min)}–${pts(r.max)}</td>`}
        <td class="wi-win">${result}</td></tr>`;
    }
    html += `</tbody></table></div>
      <p class="muted small">Chance of 1st splits ties evenly, since the tiebreaker (title game total) can’t be projected. Lines not set yet are projected from team ratings${D.ratings.asOf ? ` (title odds as of ${esc(D.ratings.asOf)})` : ''}; real lines are used once they’re in.</p>`;

    // Games
    for (const rd of Scoring.ROUND_ORDER) {
      const gs = remaining.filter(g => g.round === rd);
      if (!gs.length) continue;
      html += `<h2>${ROUND_NAMES[rd]}</h2><div class="wi-games">`;
      for (const g of gs) html += whatIfGame(g, possible[g.id], res.gameWin[g.id] || {});
      html += '</div>';
    }
    return html;
  }

  const pctSmall = p => p >= 1 ? '100%' : p <= 0 ? '0%' : p > 0.995 ? '>99%' : p < 0.005 ? '<1%' : Math.round(p * 100) + '%';

  function whatIfGame(g, slots, win) {
    const R = D.ratings.ratings;
    const bowl = (g.label || '').split(' · ')[1] || g.label;
    const pick = wiPicks[g.id];
    const set = slots.map(s => s.filter(Boolean));
    const known = set[0].length === 1 && set[1].length === 1;
    let line = 'Line depends on who gets there';
    let ptsFor = () => null;
    if (known) {
      const [a, b] = [set[0][0], set[1][0]];
      const l = Sim.lineFor(g, a, b, R);
      line = !l ? 'No line' : !l.favorite ? 'Pick’em' : `${l.projected ? 'Projected: ' : ''}${esc(D.teamById[l.favorite].name)} −${l.spread}`;
      ptsFor = t => Scoring.winPoints(g.round, !!(l && l.favorite && l.spread > 0 && t !== l.favorite), D.config);
    }
    const lv = D.live[g.id];
    const btn = t => {
      const p = win[t] || 0, w = ptsFor(t);
      return `<button type="button" class="wi-team ${pick === t ? 'on' : ''}" data-wi-game="${esc(g.id)}" data-wi-team="${esc(t)}" aria-pressed="${pick === t}">
        <span class="wi-name">${teamLabel(t, { noSeed: true })}${lv && lv.scores[t] != null ? ` <span class="muted">${lv.scores[t]}</span>` : ''}</span>
        <span class="wi-meta">${pick === t ? 'Picked' : pctSmall(p)}${w != null ? ` · ${pts(w)} pts` : ''}</span></button>`;
    };
    return `<div class="wi-game"><div class="wi-head"><span>${esc(bowl)}</span><span class="muted">${lv ? `<span class="live-clock"><span class="live-dot"></span>${esc(lv.detail)}</span>` : esc(line)}</span></div>
      ${set.map((s, i) => `<div class="wi-slot">${s.length ? s.map(btn).join('') : `<span class="muted">${esc(slotName(g._raw.teams[i]))}</span>`}</div>`).join('<div class="wi-vs">vs</div>')}
    </div>`;
  }

  $app.addEventListener('click', e => {
    const b = e.target.closest('[data-wi-game]');
    if (b) {
      const id = b.dataset.wiGame, t = b.dataset.wiTeam;
      wiPicks = wiPicks[id] === t ? Sim.clearPick(D.st.resolved, wiPicks, id) : Sim.applyPick(D.st.resolved, wiPicks, id, t);
      saveWhatIf(); render(true); return;
    }
    if (e.target.closest('#wi-reset')) { wiPicks = {}; saveWhatIf(); render(true); }
  });

  function viewRules() {
    const c = D.config;
    const rp = c.roundPoints;
    const bonus = k => pts(rp[k] * (1 + c.underdogBonusPct));
    return `<div class="rules">
      <h1>How it works</h1>
      <ol>
        <li><strong>Build a roster.</strong> You have <strong>${money(c.salaryCap)}</strong>. Buy any set of the 12 playoff teams from the <a href="#/market">market</a>. More than one player can own the same team.</li>
        <li><strong>Rosters lock</strong> before the first kickoff${c.lockTime ? ` (${new Date(c.lockTime).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })})` : ''}, and there are no changes after that.</li>
        <li><strong>Score points</strong> every time a team you own wins:
          <div class="table-wrap"><table><thead><tr><th>Round</th><th class="num">Win</th><th class="num">Underdog win</th></tr></thead><tbody>
            ${Scoring.ROUND_ORDER.map(k => `<tr><td>${ROUND_NAMES[k]}</td><td class="num">${pts(rp[k])}</td><td class="num">${bonus(k)}</td></tr>`).join('')}
          </tbody></table></div>
          An <strong>underdog win</strong> means the team was the underdog on the spread locked before kickoff and won outright. It earns +${pct(c.underdogBonusPct)}. Seeds 1–4 have byes, so they can't score in the first round.</li>
        <li><strong>Tiebreaker:</strong> with your roster, guess the total points in the title game. Closest wins. If players are still tied after that, they share the spot.</li>
      </ol>
      <h2>Pricing</h2>
      <p class="muted">${esc(c.pricing || '')} Exp pts on the Market page is each team's expected points over the whole playoff.</p>
    </div>`;
  }

  // ---------- Router ----------

  // ---------- Roster builder ("spend your $100") ----------
  // Lives only on the player's phone (localStorage). Nothing is submitted; they copy/share the text to the commissioner.

  const BUILD_KEY = 'cfpickem.build.' + (location.pathname || '/');
  let build = null;      // { teams: [ids], name, tiebreaker, sort }

  function loadBuild() {
    if (build) return build;
    try { build = JSON.parse(localStorage.getItem(BUILD_KEY)) || {}; } catch { build = {}; }
    build.teams = (build.teams || []).filter(id => D.teamById[id]);
    build.sort = build.sort || 'price';
    return build;
  }
  function saveBuild() {
    try { localStorage.setItem(BUILD_KEY, JSON.stringify(build)); } catch { /* private mode: fine */ }
  }
  const buildSpent = () => build.teams.reduce((s, id) => s + D.teamById[id].price, 0);

  function buildMessage() {
    const cap = D.config.salaryCap;
    const teams = build.teams.slice().sort((a, b) => D.teamById[b].price - D.teamById[a].price)
      .map(id => `${D.teamById[id].name} (${money(D.teamById[id].price)})`);
    return [
      `${D.config.title} roster${build.name ? ' — ' + build.name.trim() : ''}`,
      `Teams: ${teams.join(', ') || 'none'}`,
      `Total: ${money(buildSpent())} of ${money(cap)}`,
      `Tiebreaker (title game total points): ${build.tiebreaker || '?'}`,
    ].join('\n');
  }

  function viewBuild() {
    loadBuild();
    const cap = D.config.salaryCap;
    const spent = buildSpent();
    const left = cap - spent;
    const chance = build.teams.reduce((s, id) => s + (D.teamById[id].titleProb || 0), 0);
    const sorted = D.teams.slice().sort(build.sort === 'seed'
      ? (a, b) => a.seed - b.seed
      : (a, b) => b.price - a.price || a.seed - b.seed);

    const rows = sorted.map(t => {
      const on = build.teams.includes(t.id);
      const cant = !on && t.price > left;
      const bye = t.seed <= 4;
      return `<button type="button" class="pick ${on ? 'on' : ''} ${cant ? 'cant' : ''}" data-pick="${t.id}"
          aria-pressed="${on}" ${cant ? 'aria-disabled="true"' : ''} style="--c:${esc(t.color)}">
        <span class="check" aria-hidden="true">${on ? '✓' : ''}</span>
        <span class="who">
          <span class="nm"><span class="seed">${t.seed}</span>${esc(t.name)}</span>
          <span class="sub">${pct(t.titleProb)} title odds${bye ? ' · bye' : ''}${cant ? ` · need ${money(t.price - left)} more` : ''}</span>
        </span>
        <span class="price">${money(t.price)}</span>
      </button>`;
    }).join('');

    return `<h1>Build your roster</h1>
      ${locked() ? '<p class="lockmsg">Rosters are locked. You can still play around here, but picks are final.</p>' : ''}
      <p class="muted build-intro">Tap teams to spend your ${money(cap)}. Every win by a team you own scores points (<a href="#/rules">rules</a>). When you're happy with it, copy your picks and text them to the commissioner.</p>

      <div class="build-stats">
        <div><span class="k">Teams</span><span class="v">${build.teams.length}</span></div>
        <div><span class="k">Title chances covered</span><span class="v">${pct(chance)}</span></div>
      </div>

      <div class="seg" role="group" aria-label="Sort teams">
        <button type="button" data-bsort="price" class="${build.sort === 'price' ? 'active' : ''}">By price</button>
        <button type="button" data-bsort="seed" class="${build.sort === 'seed' ? 'active' : ''}">By seed</button>
      </div>

      <div class="picks">${rows}</div>

      <h2>Send it in</h2>
      <div class="build-form">
        <label>Your name<input id="b-name" type="text" autocomplete="nickname" maxlength="30" value="${esc(build.name || '')}" placeholder="e.g. Trey"></label>
        <label>Tiebreaker: total points in the title game<input id="b-tb" type="number" inputmode="numeric" min="0" max="200" value="${esc(build.tiebreaker || '')}" placeholder="e.g. 51"></label>
        <pre id="b-msg" class="msg">${esc(buildMessage())}</pre>
        <div class="build-actions">
          <button type="button" id="b-copy" class="btn primary" ${build.teams.length ? '' : 'disabled'}>Copy picks</button>
          ${navigator.share ? `<button type="button" id="b-share" class="btn" ${build.teams.length ? '' : 'disabled'}>Share…</button>` : ''}
          <button type="button" id="b-clear" class="btn ghost" ${build.teams.length ? '' : 'disabled'}>Start over</button>
        </div>
        <p id="b-status" class="muted" role="status"></p>
      </div>

      <div class="budget-bar" aria-live="polite">
        <div class="budget-row">
          <span><strong class="${left < 0 ? 'over' : ''}">${money(left)}</strong> left</span>
          <span class="muted">${money(spent)} of ${money(cap)} spent</span>
        </div>
        <div class="meter"><div style="width:${Math.min(100, spent / cap * 100)}%"></div></div>
      </div>`;
  }

  function rerenderBuild() {
    const y = window.scrollY;
    $app.innerHTML = viewBuild();
    window.scrollTo(0, y);
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back below */ }
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }

  $app.addEventListener('click', async e => {
    if (!build || !location.hash.startsWith('#/build')) return;
    const pick = e.target.closest('[data-pick]');
    if (pick) {
      const id = pick.dataset.pick;
      const i = build.teams.indexOf(id);
      if (i >= 0) build.teams.splice(i, 1);
      else if (D.teamById[id].price <= D.config.salaryCap - buildSpent()) build.teams.push(id);
      else return;   // can't afford it
      saveBuild(); rerenderBuild();
      return;
    }
    const sort = e.target.closest('[data-bsort]');
    if (sort) { build.sort = sort.dataset.bsort; saveBuild(); rerenderBuild(); return; }
    const status = document.getElementById('b-status');
    if (e.target.closest('#b-copy')) {
      status.textContent = (await copyText(buildMessage())) ? 'Copied! Paste it in a text to the commissioner.' : 'Couldn’t copy. Press and hold the text above to copy it.';
    } else if (e.target.closest('#b-share')) {
      try { await navigator.share({ text: buildMessage() }); } catch { /* user cancelled */ }
    } else if (e.target.closest('#b-clear')) {
      build.teams = []; saveBuild(); rerenderBuild();
    }
  });
  $app.addEventListener('input', e => {
    if (!build || !location.hash.startsWith('#/build')) return;
    if (e.target.id === 'b-name') build.name = e.target.value;
    else if (e.target.id === 'b-tb') build.tiebreaker = e.target.value;
    else return;
    saveBuild();
    const msg = document.getElementById('b-msg');
    if (msg) msg.textContent = buildMessage();
  });

  function render(keep) {
    const oldTrack = keep && $app.querySelector('.bracket');
    const keepX = oldTrack ? oldTrack.scrollLeft : null, keepY = window.scrollY;
    const parts = location.hash.replace(/^#\/?/, '').split('/');
    const route = parts[0] || '';
    document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('active', a.dataset.route === (route === 'game' ? 'bracket' : route)));
    let html;
    switch (route) {
      case 'bracket': html = viewBracket(); break;
      case 'market': html = viewMarket(); break;
      case 'picks': html = viewPicks(); break;
      case 'rules': html = viewRules(); break;
      case 'build': html = viewBuild(); break;
      case 'player': html = viewPlayer(decodeURIComponent(parts.slice(1).join('/'))); break;
      case 'game': html = viewGame(decodeURIComponent(parts[1] || '')); break;
      case 'whatif': html = viewWhatIf(); break;
      default: html = viewStandings();
    }
    $app.innerHTML = html;
    if (route === 'bracket') setupBracketSwipe();
    if (route === 'game') { drawWinChart(); maybeLoadSummary(decodeURIComponent(parts[1] || '')); }
    if (!keep) { window.scrollTo(0, 0); return; }
    window.scrollTo(0, keepY);
    const track = $app.querySelector('.bracket');
    if (track && keepX != null) track.scrollLeft = keepX;
  }

  /** Phone bracket: tabs jump between rounds, the active tab follows the swipe, and it opens on the current round. */
  function setupBracketSwipe() {
    const track = $app.querySelector('.bracket');
    const tabs = [...$app.querySelectorAll('.round-tabs button')];
    const rounds = [...track.querySelectorAll('.round')];
    if (!tabs.length || getComputedStyle(track).overflowX !== 'auto') return;   // desktop layout

    const pad = parseFloat(getComputedStyle(track).paddingLeft) || 0;
    // .bracket is position:relative, so offsetLeft is measured inside the track.
    const goTo = (i, smooth) => track.scrollTo({ left: rounds[i].offsetLeft - pad, behavior: smooth ? 'smooth' : 'auto' });
    const mark = i => tabs.forEach((t, j) => { t.classList.toggle('active', j === i); t.setAttribute('aria-selected', j === i); });
    tabs.forEach((t, i) => t.addEventListener('click', () => { goTo(i, true); mark(i); }));

    let ticking = false;
    track.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        // Active round = the one whose left edge is closest to the scroll position.
        let best = 0;
        rounds.forEach((r, i) => {
          if (Math.abs(r.offsetLeft - pad - track.scrollLeft) < Math.abs(rounds[best].offsetLeft - pad - track.scrollLeft)) best = i;
        });
        mark(best);
      });
    }, { passive: true });

    // Open on the round with the next unplayed game.
    const next = D.st.resolved.find(g => !g.complete);
    const start = next ? Math.max(0, Scoring.ROUND_ORDER.indexOf(next.round)) : rounds.length - 1;
    mark(start);
    goTo(start, false);
  }

  function renderChrome() {
    const box = document.getElementById('issues');
    if (D.issues.length) {
      box.hidden = false;
      box.innerHTML = `<strong>Data problems (commissioner):</strong><ul>${D.issues.map(i => `<li>${esc(i)}</li>`).join('')}</ul>`;
    }
    document.getElementById('footer').textContent =
      `Last updated ${D.config.lastUpdated || '—'} · Live scores from ESPN during games. Finals are saved automatically within about 15 minutes; tell the commissioner if something looks wrong.`;
    document.title = `${D.config.title} ${D.config.season}`;
  }

  load().then(() => {
    renderChrome();
    render();
    window.addEventListener('hashchange', () => render());
    pollLive();
    setInterval(() => { const id = currentGameId(); if (id) maybeLoadSummary(id); }, 15e3);
    let resizeT;
    window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (currentGameId()) drawWinChart(); }, 150); });
  }).catch(err => {
    $app.innerHTML = `<div class="empty"><strong>Couldn’t load data.</strong><p class="muted">${esc(err.message)}</p>
      <p class="muted">If you opened index.html straight from disk, serve the folder instead, e.g. <code>npx serve</code>.</p></div>`;
  });
})();
