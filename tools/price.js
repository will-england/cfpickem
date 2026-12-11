// Sets team prices from expected points. Run: node tools/price.js  (add --write to save to data/teams.json)
//
// Expected points for a team = P(win 1st round) x 1st-round points (bye teams: 0)
//                            + P(reach semifinal) x QF points
//                            + P(reach final)     x SF points
//                            + P(win title)       x title points
// First-round win chances come from the locked spreads in games.json; later rounds come from
// futures odds in odds.json, de-vigged so each column sums to 4 semifinalists, 2 finalists, 1 champion.
// A first-round underdog's win counts with the underdog bonus. Later-round bonuses are left out
// because those matchups and lines aren't known yet.
// Price = max(minPrice, round(expected points share x fieldTotal)).
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'data');
const read = f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const config = read('config.json'), teams = read('teams.json'), games = read('games.json'), odds = read('odds.json');
const { fieldTotal, minPrice, spreadSd } = odds.pricing;
const rp = config.roundPoints, bonus = 1 + (config.underdogBonusPct || 0);

function impliedProb(s) {
  s = String(s).trim();
  if (/^even$/i.test(s)) return 0.5;
  const toOne = s.match(/^(\d+(?:\.\d+)?)-1$/);
  if (toOne) return 1 / (Number(toOne[1]) + 1);
  const n = Number(s);
  if (!Number.isFinite(n) || n === 0) throw new Error(`Can't read odds "${s}"`);
  return n > 0 ? 100 / (n + 100) : -n / (-n + 100);
}
function normCdf(x) {   // Abramowitz-Stegun approximation
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

const ids = teams.map(t => t.id);
function column(key, total) {
  const raw = Object.fromEntries(ids.map(id => {
    if (!odds.futures[id]) throw new Error(`odds.json has no futures for "${id}"`);
    return [id, impliedProb(odds.futures[id][key])];
  }));
  const sum = ids.reduce((s, id) => s + raw[id], 0);
  return Object.fromEntries(ids.map(id => [id, raw[id] / sum * total]));
}
const champ = column('champ', 1), final = column('final', 2), semi = column('semi', 4);

const r1Win = {}, r1Dog = {};
for (const g of games.filter(g => g.round === 'R1')) {
  if (!g.favorite || g.spread == null) throw new Error(`${g.id} needs a favorite and spread`);
  const dog = g.teams.find(t => t !== g.favorite);
  r1Win[g.favorite] = normCdf(g.spread / spreadSd);
  r1Win[dog] = 1 - r1Win[g.favorite];
  if (g.spread > 0) r1Dog[dog] = true;
}

const ev = {};
for (const id of ids) {
  const r1 = id in r1Win ? r1Win[id] * rp.R1 * (r1Dog[id] ? bonus : 1) : 0;
  ev[id] = r1 + semi[id] * rp.QF + final[id] * rp.SF + champ[id] * rp.F;
}
const totalEv = ids.reduce((s, id) => s + ev[id], 0);
const price = Object.fromEntries(ids.map(id => [id, Math.max(minPrice, Math.round(ev[id] / totalEv * fieldTotal))]));

const rows = teams.slice().sort((a, b) => ev[b.id] - ev[a.id]);
console.log('Team          R1 win  reach SF  reach F   champ   exp pts   price');
for (const t of rows) {
  const r1 = t.id in r1Win ? (r1Win[t.id] * 100).toFixed(0).padStart(5) + '%' : '   bye';
  console.log(t.name.padEnd(13), r1, (semi[t.id] * 100).toFixed(0).padStart(7) + '%', (final[t.id] * 100).toFixed(0).padStart(7) + '%',
    (champ[t.id] * 100).toFixed(1).padStart(6) + '%', ev[t.id].toFixed(2).padStart(8), ('$' + price[t.id]).padStart(7), `(was $${t.price})`);
}
const sum = ids.reduce((s, id) => s + price[id], 0);
const top3 = rows.slice(0, 3).reduce((s, t) => s + price[t.id], 0);
console.log(`\nField total $${sum} · top three $${top3} · total expected points ${totalEv.toFixed(1)}`);

if (process.argv.includes('--write')) {
  for (const t of teams) {
    t.titleProb = +champ[t.id].toFixed(4);
    t.expPoints = +ev[t.id].toFixed(2);
    t.price = price[t.id];
    t.oddsSource = `Sportsbook ${odds.futures[t.id].champ}`;
  }
  fs.writeFileSync(path.join(dir, 'teams.json'), '[\n' + teams.map(t => '  ' + JSON.stringify(t)).join(',\n') + '\n]\n');
  console.log('Wrote data/teams.json');
}
