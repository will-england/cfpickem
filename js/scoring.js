/* CFPickem scoring engine. Pure functions, no DOM. Works in the browser (window.Scoring) and Node (require). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Scoring = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ROUND_ORDER = ['R1', 'QF', 'SF', 'F'];
  // Above this many outcome scenarios, skip the "who can still win" search (everyone is treated as alive).
  const MAX_SCENARIOS = 600000;

  /** Resolve {winnerOf} slots and derive winners from scores. Games must be listed so feeders come first. */
  function resolveGames(games) {
    const byId = {};
    const out = [];
    for (const g of games) {
      const teams = g.teams.map(t => {
        if (t && typeof t === 'object' && t.winnerOf) {
          const src = byId[t.winnerOf];
          return src && src.winner ? src.winner : null;
        }
        return t || null;
      });
      let winner = null;
      let loser = null;
      let total = null;
      const complete = !!(g.scores && teams[0] && teams[1] &&
        g.scores[teams[0]] != null && g.scores[teams[1]] != null);
      if (complete) {
        const a = g.scores[teams[0]], b = g.scores[teams[1]];
        if (a !== b) {
          winner = a > b ? teams[0] : teams[1];
          loser = a > b ? teams[1] : teams[0];
        }
        total = a + b;
      }
      const r = Object.assign({}, g, { teams, winner, loser, complete: complete && !!winner, total });
      byId[g.id] = r;
      out.push(r);
    }
    return out;
  }

  /** True when the given winner beat the locked spread favorite outright. */
  function isUnderdogWin(game, winner) {
    return !!(game.favorite && game.spread > 0 && winner && winner !== game.favorite);
  }

  /** Points a winning team earns for one game. */
  function winPoints(round, underdog, config) {
    const base = config.roundPoints[round] || 0;
    return base + (underdog ? base * (config.underdogBonusPct || 0) : 0);
  }

  /** Points earned so far per team, plus elimination status. */
  function teamResults(resolved, teams, config) {
    const res = {};
    for (const t of teams) res[t.id] = { points: 0, wins: [], eliminated: false };
    for (const g of resolved) {
      if (!g.complete) continue;
      const underdog = isUnderdogWin(g, g.winner);
      const pts = winPoints(g.round, underdog, config);
      if (res[g.winner]) {
        res[g.winner].points += pts;
        res[g.winner].wins.push({ game: g.id, round: g.round, points: pts, underdog });
      }
      if (res[g.loser]) res[g.loser].eliminated = true;
    }
    return res;
  }

  /**
   * Walk every remaining outcome. For games with no locked spread yet, branch on
   * "winner was the underdog" too, since that changes the points.
   * Calls onLeaf(extraPointsByTeamId) for each scenario.
   */
  function enumerate(resolved, config, onLeaf, limit) {
    const remaining = resolved.filter(g => !g.complete);
    // Estimate the scenario count first.
    const spreadKnown = g => !!g.favorite || g.spread === 0;
    let est = 1;
    for (const g of remaining) {
      est *= spreadKnown(g) ? 2 : 4;
      if (est > limit) return false;
    }
    const winners = {};
    for (const g of resolved) if (g.complete) winners[g.id] = g.winner;
    const extra = {};

    // Slots must be re-resolved per scenario, so read the original {winnerOf} definitions.
    function slot(g, i) {
      const t = (g._raw || g).teams[i];
      if (t && typeof t === 'object' && t.winnerOf) return winners[t.winnerOf] || null;
      return t;
    }

    function step(i) {
      if (i === remaining.length) { onLeaf(extra); return; }
      const g = remaining[i];
      const a = slot(g, 0), b = slot(g, 1);
      for (const w of [a, b]) {
        if (!w) continue;
        const options = spreadKnown(g) ? [isUnderdogWin(g, w)] : [false, true];
        for (const dog of options) {
          const pts = winPoints(g.round, dog, config);
          extra[w] = (extra[w] || 0) + pts;
          winners[g.id] = w;
          step(i + 1);
          extra[w] -= pts;
        }
      }
      delete winners[g.id];
    }
    step(0);
    return true;
  }

  function finalGame(resolved) {
    return resolved.find(g => g.round === 'F') || null;
  }

  /** Full standings for the leaderboard. */
  function standings(data) {
    const { config, teams, games, entries } = data;
    const resolved = resolveGames(games);
    // keep the original slot definitions for scenario enumeration
    resolved.forEach((g, i) => { g._raw = games[i]; });
    const tr = teamResults(resolved, teams, config);
    const teamById = Object.fromEntries(teams.map(t => [t.id, t]));

    const rows = entries.map(e => {
      const owned = e.teams.filter(id => teamById[id]);
      const points = owned.reduce((s, id) => s + tr[id].points, 0);
      const spent = owned.reduce((s, id) => s + teamById[id].price, 0);
      const alive = owned.filter(id => !tr[id].eliminated);
      return { name: e.name, entry: e, owned, points, spent, alive, maxPossible: points, bestRank: 1 };
    });

    // Max possible + best possible rank across every remaining scenario.
    const ownedIdx = rows.map(r => r.owned);
    const ok = enumerate(resolved, config, extra => {
      const totals = rows.map((r, i) => r.points + ownedIdx[i].reduce((s, id) => s + (extra[id] || 0), 0));
      for (let i = 0; i < rows.length; i++) {
        if (totals[i] > rows[i].maxPossible) rows[i].maxPossible = totals[i];
        let better = 0;
        for (let j = 0; j < rows.length; j++) if (totals[j] > totals[i]) better++;
        if (better + 1 < rows[i]._best || rows[i]._best == null) rows[i]._best = better + 1;
      }
    }, MAX_SCENARIOS);
    for (const r of rows) {
      if (ok) r.bestRank = r._best == null ? 1 : r._best;
      else r.maxPossible = r.points + r.alive.reduce((s, id) => s + maxRemainingForTeam(id, resolved, config), 0);
      delete r._best;
    }
    if (rows.length === 0 || !resolved.some(g => !g.complete)) rows.forEach(r => { r.maxPossible = r.points; });

    // Tiebreaker once the title game is final.
    const fin = finalGame(resolved);
    const finalTotal = fin && fin.complete ? fin.total : null;
    for (const r of rows) {
      r.tiebreakDiff = finalTotal != null && r.entry.tiebreaker != null
        ? Math.abs(r.entry.tiebreaker - finalTotal) : null;
    }

    rows.sort((a, b) => b.points - a.points ||
      (finalTotal != null ? (a.tiebreakDiff ?? 1e9) - (b.tiebreakDiff ?? 1e9) : 0) ||
      a.name.localeCompare(b.name));

    // Ranks (shared when tied on points and, after the final, tiebreaker).
    const same = (a, b) => a.points === b.points && (finalTotal == null || a.tiebreakDiff === b.tiebreakDiff);
    rows.forEach((r, i) => { r.rank = i > 0 && same(r, rows[i - 1]) ? rows[i - 1].rank : i + 1; });

    // Payouts: tied groups split the places they cover.
    const pot = (config.entryFee || 0) * entries.length;
    const places = placeAmounts(config.payouts, pot);
    let i = 0;
    while (i < rows.length) {
      let j = i;
      while (j + 1 < rows.length && rows[j + 1].rank === rows[i].rank) j++;
      let sum = 0;
      for (let k = i; k <= j; k++) sum += places[k] || 0;
      for (let k = i; k <= j; k++) rows[k].payout = sum / (j - i + 1);
      i = j + 1;
    }
    const finished = !!(fin && fin.complete);
    rows.forEach(r => { r.tiedOnPoints = rows.filter(o => o.points === r.points).length > 1; });

    return { rows, resolved, teamResults: tr, pot, finalTotal, finished, scenariosChecked: ok };
  }

  /**
   * Dollar amount per place. Each payout is one of:
   *   { "amount": 20 }   fixed dollars
   *   { "pct": 0.3 }     share of the pot
   *   { "rest": true }   whatever is left after the others
   * (A bare number is treated as a share of the pot.)
   */
  function placeAmounts(payouts, pot) {
    const list = (payouts || []).map(p => (typeof p === 'number' ? { pct: p } : p));
    const fixed = list.map(p => (p.amount != null ? p.amount : p.pct != null ? p.pct * pot : 0));
    const used = fixed.reduce((s, x) => s + x, 0);
    const rests = list.filter(p => p.rest).length;
    const left = Math.max(0, pot - used);
    return list.map((p, i) => (p.rest ? left / rests : Math.min(fixed[i], pot)));
  }

  /** Upper bound when the scenario search is skipped: win out with every bonus. */
  function maxRemainingForTeam(id, resolved, config) {
    // Rounds still ahead for this team = rounds of incomplete games it is in or could reach.
    const done = new Set(resolved.filter(g => g.complete && g.winner === id).map(g => g.round));
    const byeSeed = resolved.some(g => g.round === 'QF' && g._raw && g._raw.teams.includes(id));
    let total = 0;
    for (const rd of ROUND_ORDER) {
      if (rd === 'R1' && byeSeed) continue;
      if (done.has(rd)) continue;
      total += winPoints(rd, true, config);
    }
    return total;
  }

  /** Data problems worth showing to the organizer. */
  function validate(data) {
    const { config, teams, games, entries } = data;
    const issues = [];
    const teamById = Object.fromEntries(teams.map(t => [t.id, t]));
    const names = new Set();
    for (const e of entries) {
      if (names.has(e.name)) issues.push(`Duplicate player name: ${e.name}`);
      names.add(e.name);
      const seen = new Set();
      let spent = 0;
      for (const id of e.teams) {
        if (!teamById[id]) issues.push(`${e.name}: unknown team "${id}"`);
        else spent += teamById[id].price;
        if (seen.has(id)) issues.push(`${e.name}: owns ${id} twice`);
        seen.add(id);
      }
      if (spent > config.salaryCap) issues.push(`${e.name}: spent $${spent}, over the $${config.salaryCap} cap`);
      // An empty roster is a player who hasn't submitted yet, which isn't an error.
      if (e.teams.length && e.tiebreaker == null) issues.push(`${e.name}: no tiebreaker`);
    }
    const resolved = resolveGames(games);
    for (const g of resolved) {
      if (g.scores) {
        const keys = Object.keys(g.scores);
        for (const k of keys) if (!g.teams.includes(k)) issues.push(`${g.id}: score for "${k}", who isn't in this game`);
        if (g.teams[0] && g.teams[1] && g.scores[g.teams[0]] != null && g.scores[g.teams[0]] === g.scores[g.teams[1]])
          issues.push(`${g.id}: scores are tied`);
      }
      if (g.favorite && g.teams[0] && g.teams[1] && !g.teams.includes(g.favorite))
        issues.push(`${g.id}: favorite "${g.favorite}" isn't in this game`);
    }
    return issues;
  }

  return { ROUND_ORDER, placeAmounts, resolveGames, isUnderdogWin, winPoints, teamResults, standings, validate };
});
