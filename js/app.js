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
    const [config, teams, games, entries] = await Promise.all(
      ['config.json', 'teams.json', 'games.json', 'entries.json'].map(get));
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
      baseGames, live: {}, unofficial: [], proj: null, liveAt: null, liveSig: '',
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
        D.liveAt = new Date();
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
  const anyLive = () => Object.keys(D.live).length > 0 || D.unofficial.length > 0;
  const liveTime = () => D.liveAt ? D.liveAt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';

  function liveBox() {
    if (!anyLive()) return '';
    const byId = Object.fromEntries(D.st.resolved.map(g => [g.id, g]));
    const row = (g, scores, status, cls) => {
      const [a, b] = g.teams;
      const lead = scores[a] === scores[b] ? null : scores[a] > scores[b] ? a : b;
      const side = id => `<span class="${lead === id ? 'lead' : ''}">${esc(D.teamById[id].name)} ${scores[id]}</span>`;
      return `<div class="live-game"><div>${side(a)} <span class="muted">–</span> ${side(b)}</div>
        <div class="live-status"><span class="${cls}">${esc(status)}</span></div></div>`;
    };
    let html = `<div class="live-box"><div class="live-head"><span class="live-dot"></span>Live from ESPN<span class="muted"> · updated ${liveTime()}</span></div>`;
    for (const [id, l] of Object.entries(D.live)) html += row(byId[id], l.scores, l.detail, 'live-clock');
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
      <div class="meta when">${D.live[g.id] ? `<span class="live-clock"><span class="live-dot"></span>${esc(D.live[g.id].detail)}</span>`
        : D.unofficial.includes(g.id) ? '<span>Final (unofficial)</span>' : `<span>${esc(kickoffText(g))}</span>`}<span>${esc(g.tv || '')}</span></div>
      ${who ? `<div class="owners">${who}</div>` : ''}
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
    document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('active', a.dataset.route === route));
    let html;
    switch (route) {
      case 'bracket': html = viewBracket(); break;
      case 'market': html = viewMarket(); break;
      case 'picks': html = viewPicks(); break;
      case 'rules': html = viewRules(); break;
      case 'build': html = viewBuild(); break;
      case 'player': html = viewPlayer(decodeURIComponent(parts.slice(1).join('/'))); break;
      default: html = viewStandings();
    }
    $app.innerHTML = html;
    if (route === 'bracket') setupBracketSwipe();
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
  }).catch(err => {
    $app.innerHTML = `<div class="empty"><strong>Couldn’t load data.</strong><p class="muted">${esc(err.message)}</p>
      <p class="muted">If you opened index.html straight from disk, serve the folder instead, e.g. <code>npx serve</code>.</p></div>`;
  });
})();
