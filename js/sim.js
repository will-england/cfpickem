/* Scenario model for the games still to play. Shared by the What-if page and tools/ratings.js.
   - A game uses its real line once one is set (games.json); otherwise a line projected from
     team ratings (data/ratings.json): favorite = higher rating, spread = gap to the nearest half point.
   - Win chance = Normal CDF(spread / SD), as in team pricing. A live game uses ESPN's live chance.
   - Every remaining outcome is enumerated exactly (at most 2^11), so there is no sampling noise. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./scoring.js'));
  else root.Sim = factory(root.Scoring);
})(typeof self !== 'undefined' ? self : this, function (Scoring) {
  function normCdf(x) {   // Abramowitz-Stegun, same as tools/price.js
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const d = 0.3989423 * Math.exp(-x * x / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return x > 0 ? 1 - p : p;
  }

  /** American odds ("+320", "-150", "Even", "25-1") to an implied chance. */
  function impliedProb(s) {
    s = String(s).trim();
    if (/^even$/i.test(s)) return 0.5;
    const toOne = s.match(/^(\d+(?:\.\d+)?)-1$/);
    if (toOne) return 1 / (Number(toOne[1]) + 1);
    const n = Number(s);
    if (!Number.isFinite(n) || n === 0) throw new Error(`Can't read odds "${s}"`);
    return n > 0 ? 100 / (n + 100) : -n / (-n + 100);
  }

  /** Resolve games and keep each one's original slots (who feeds it), which the functions below need. */
  function resolve(games) {
    const r = Scoring.resolveGames(games);
    r.forEach((g, i) => { g._raw = games[i]; });
    return r;
  }
  function need(resolved) {
    if (!resolved.every(g => g._raw)) throw new Error('Sim needs games from Sim.resolve() or Scoring.standings().resolved');
  }

  /** Projected line from ratings. Equal ratings = pick'em (no underdog). */
  function projLine(R, a, b) {
    if (R[a] == null || R[b] == null) return null;
    const d = R[a] - R[b];
    const spread = Math.round(Math.abs(d) * 2) / 2;
    return { favorite: spread === 0 ? null : d > 0 ? a : b, spread, projected: true };
  }

  /** The line for game g played by a and b: the real one when g's teams are known and it has one. */
  function lineFor(g, a, b, R) {
    const known = g.teams[0] && g.teams[1] && [a, b].every(t => g.teams.includes(t));
    if (known && g.favorite && g.spread > 0 && (g.favorite === a || g.favorite === b)) return { favorite: g.favorite, spread: g.spread, projected: false };
    if (known && g.spread === 0) return { favorite: null, spread: 0, projected: false };
    return projLine(R, a, b);
  }

  /** Chance that `a` beats `b` under a line (null line = coin flip). */
  function chanceFromLine(line, a, sd) {
    if (!line || !(line.spread > 0) || !line.favorite) return 0.5;
    const pf = normCdf(line.spread / sd);
    return line.favorite === a ? pf : 1 - pf;
  }

  /**
   * Walk every outcome of the games still to play.
   * opts: { resolved (Scoring.resolveGames output, finished games complete), config, ratings, sd,
   *         picks: { gameId: teamId } (forced winners), live: { gameId: { teamId: chance } } }
   * onLeaf(weight, full, teamPts, winners): weight = chance given the picks (weights sum to 1),
   * full = chance of the whole outcome under the model (picked games included).
   */
  function enumerate(opts, onLeaf) {
    const { resolved, config, ratings: R, sd } = opts;
    need(resolved);
    const picks = prune(resolved, opts.picks || {}), live = opts.live || {};
    const remaining = resolved.filter(g => !g.complete);
    const winners = {};
    for (const g of resolved) if (g.complete) winners[g.id] = g.winner;
    const teamPts = {};
    const slot = (g, i) => {
      const t = g._raw.teams[i];
      return t && typeof t === 'object' && t.winnerOf ? winners[t.winnerOf] || null : t;
    };
    function step(i, weight, full) {
      if (i === remaining.length) { onLeaf(weight, full, teamPts, winners); return; }
      const g = remaining[i];
      const a = slot(g, 0), b = slot(g, 1);
      if (!a || !b) throw new Error(`${g.id}: can't tell who plays`);
      const line = lineFor(g, a, b, R);
      const lp = live[g.id];
      const pa = lp && lp[a] != null ? lp[a] : chanceFromLine(line, a, sd);
      for (const [w, p] of [[a, pa], [b, 1 - pa]]) {
        if (picks[g.id] && picks[g.id] !== w) continue;
        if (!picks[g.id] && p === 0) continue;
        const pts = Scoring.winPoints(g.round, !!(line && line.favorite && line.spread > 0 && w !== line.favorite), config);
        teamPts[w] = (teamPts[w] || 0) + pts;
        winners[g.id] = w;
        step(i + 1, picks[g.id] ? weight : weight * p, full * p);
        teamPts[w] -= pts;
      }
      delete winners[g.id];
    }
    step(0, 1, 1);
  }

  /** Teams that can still be in each slot of each remaining game, given the picks. */
  function possibleTeams(resolved, picks) {
    need(resolved);
    const out = {}, canWin = {};
    for (const g of resolved) {
      const slots = g._raw.teams.map((t, i) => {
        if (g.complete) return [g.teams[i]];
        if (t && typeof t === 'object' && t.winnerOf) return canWin[t.winnerOf] || [];
        return [t];
      });
      out[g.id] = slots;
      canWin[g.id] = g.complete ? [g.winner] : picks[g.id] ? [picks[g.id]] : [...slots[0], ...slots[1]];
    }
    return out;
  }

  /**
   * Apply a pick: team `t` wins game `id`, along with every earlier game it needs to win to get there.
   * Then drop later picks that are no longer possible. Returns the new picks.
   */
  function applyPick(resolved, picks, id, t) {
    const prev = picks[id];
    let next = Object.assign({}, picks);
    // Switching a game to the other team: the old team's later picks went through this game.
    if (prev && prev !== t) next = clearPick(resolved, next, id);
    return prune(resolved, fill(resolved, next, id, t));
  }

  /** Set `t` as the winner of `id` and of every earlier game it had to win to get there. */
  function fill(resolved, picks, id, t) {
    const next = Object.assign({}, picks);
    const byId = Object.fromEntries(resolved.map(g => [g.id, g]));
    const open = possibleTeams(resolved, {});   // who can reach each game with nothing picked
    const setWin = (gid, team) => {
      const g = byId[gid];
      if (!g || g.complete) return;
      next[gid] = team;
      // The team came through exactly one feeder game: it must have won that one too.
      for (const s of g._raw.teams) {
        if (s && typeof s === 'object' && s.winnerOf && open[s.winnerOf].flat().includes(team)) setWin(s.winnerOf, team);
      }
    };
    setWin(id, t);
    return next;
  }

  /** Clear a pick, and that team's picks in later games (they needed this win). */
  function clearPick(resolved, picks, id) {
    const next = Object.assign({}, picks);
    const t = next[id];
    delete next[id];
    if (t) for (const g of resolved) if (next[g.id] === t && feedsInto(resolved, id, g.id)) delete next[g.id];
    return prune(resolved, next);
  }

  /** True when game `from` is on the path into game `to`. */
  function feedsInto(resolved, from, to) {
    const byId = Object.fromEntries(resolved.map(g => [g.id, g]));
    const walk = gid => (byId[gid] ? byId[gid]._raw.teams : []).some(s => s && typeof s === 'object' && s.winnerOf && (s.winnerOf === from || walk(s.winnerOf)));
    return walk(to);
  }

  /**
   * Make picks consistent: drop picks for finished games or for teams that can't get there,
   * then fill in the earlier wins each pick needs. Every set of picks goes through here.
   */
  function prune(resolved, picks) {
    let next = Object.assign({}, picks);
    for (const g of resolved) {
      if (!next[g.id]) continue;
      if (g.complete) { delete next[g.id]; continue; }
      const slots = possibleTeams(resolved, next)[g.id];
      if (!slots.flat().includes(next[g.id])) delete next[g.id];
    }
    // Later games first, so each pick pulls its team's earlier wins along.
    for (const g of resolved.slice().reverse()) if (next[g.id]) next = fill(resolved, next, g.id, next[g.id]);
    return next;
  }

  /** Title chances for every team still alive, from ratings (and real lines where set). */
  function titleChances(resolved, config, ratings, sd, live) {
    const fin = resolved.find(g => g.round === 'F');
    const champ = {};
    enumerate({ resolved, config, ratings, sd, live }, (w, full, pts, winners) => {
      champ[winners[fin.id]] = (champ[winners[fin.id]] || 0) + w;
    });
    return champ;
  }

  /**
   * Fit ratings to title odds. Teams joined by a real line keep that exact gap; each separate group
   * gets one offset, chosen so the model's title chances best match the odds (after removing the
   * book's cut). Returns { ratings, fit: { team: { book, model } } }.
   */
  function fitRatings(resolved, config, titleOdds, sd) {
    const alive = new Set();
    const remaining = resolved.filter(g => !g.complete);
    const possible = possibleTeams(resolved, {});
    for (const g of remaining) for (const s of possible[g.id]) for (const t of s) alive.add(t);
    const teams = [...alive];
    for (const t of teams) if (titleOdds[t] == null) throw new Error(`title odds missing for "${t}"`);
    const raw = Object.fromEntries(teams.map(t => [t, impliedProb(titleOdds[t])]));
    const sum = teams.reduce((s, t) => s + raw[t], 0);
    const book = Object.fromEntries(teams.map(t => [t, raw[t] / sum]));

    // Groups joined by real lines, with each team's rating relative to its group's anchor.
    const rel = {}, group = {};
    let groups = 0;
    const edges = remaining.filter(g => g.teams[0] && g.teams[1] && g.spread != null)
      .map(g => ({ a: g.teams[0], b: g.teams[1], d: g.spread === 0 ? 0 : (g.favorite === g.teams[0] ? g.spread : -g.spread) }));
    for (const t of teams) {
      if (group[t] != null) continue;
      group[t] = groups; rel[t] = 0;
      const stack = [t];
      while (stack.length) {
        const x = stack.pop();
        for (const e of edges) {
          const [y, d] = e.a === x ? [e.b, -e.d] : e.b === x ? [e.a, e.d] : [null];
          if (y == null || group[y] != null) continue;
          group[y] = groups; rel[y] = rel[x] + d; stack.push(y);
        }
      }
      groups++;
    }
    const ratingsFor = off => Object.fromEntries(teams.map(t => [t, off[group[t]] + rel[t]]));
    const loss = off => {
      const m = titleChances(resolved, config, ratingsFor(off), sd);
      return teams.reduce((s, t) => s + book[t] * Math.log(book[t] / Math.max(m[t] || 0, 1e-12)), 0);
    };
    let off = new Array(groups).fill(0), best = loss(off);
    for (const step of [8, 4, 2, 1, 0.5, 0.2, 0.1]) {   // tenths only, so rounding keeps real-line gaps exact
      let improved = true;
      while (improved) {
        improved = false;
        for (let i = 1; i < groups; i++) for (const dir of [-1, 1]) {
          const o = off.slice(); o[i] += dir * step;
          const l = loss(o);
          if (l < best - 1e-12) { off = o; best = l; improved = true; }
        }
      }
    }
    let ratings = ratingsFor(off);
    const min = Math.min(...Object.values(ratings));
    ratings = Object.fromEntries(Object.entries(ratings).map(([t, r]) => [t, Math.round((r - min) * 10) / 10]));
    const model = titleChances(resolved, config, ratings, sd);
    return { ratings, loss: best, fit: Object.fromEntries(teams.map(t => [t, { book: book[t], model: model[t] || 0 }])) };
  }

  return { resolve, normCdf, impliedProb, projLine, lineFor, chanceFromLine, enumerate, possibleTeams, applyPick, clearPick, prune, titleChances, fitRatings };
});
