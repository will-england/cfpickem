// Run: node test/scoring.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../js/scoring.js');

const load = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', f), 'utf8'));
const base = { config: load('config.json'), teams: load('teams.json'), games: load('games.json') };
const clone = x => JSON.parse(JSON.stringify(x));

const entries = [
  { name: 'Alice', teams: ['tex', 'ind', 'wake'], tiebreaker: 45 },
  { name: 'Bob', teams: ['ttu', 'bsu', 'iowa'], tiebreaker: 55 },
  { name: 'Cara', teams: ['uga'], tiebreaker: 50 },
  { name: 'Dan', teams: ['tenn', 'iowa'], tiebreaker: 48 },
  { name: 'Eve', teams: ['nd'], tiebreaker: 70 },
  { name: 'Frank', teams: ['uga'], tiebreaker: 60 },
];

function setGame(games, id, favorite, spread, scores) {
  const g = games.find(x => x.id === id);
  Object.assign(g, { favorite, spread, scores });
}

function byName(st) { return Object.fromEntries(st.rows.map(r => [r.name, r])); }
let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok -', name); }

test('real data validates with no entries', () => {
  assert.deepEqual(S.validate({ ...base, entries: [] }), []);
});

test('pre-tournament: everyone 0 points and alive', () => {
  const st = S.standings({ ...base, entries });
  for (const r of st.rows) { assert.equal(r.points, 0); assert.equal(r.bestRank, 1); }
  assert.equal(st.pot, 120);
});

// After the first round: Texas (fav) wins, Indiana (dog) wins, Tennessee (fav) wins, Texas Tech (dog) wins.
const r1 = clone(base.games);
setGame(r1, 'R1-A', 'tex', 7, { tex: 31, bsu: 17 });
setGame(r1, 'R1-B', 'byu', 2.5, { ind: 27, byu: 24 });
setGame(r1, 'R1-C', 'tenn', 10, { tenn: 35, iowa: 14 });
setGame(r1, 'R1-D', 'mia', 4, { ttu: 30, mia: 20 });

test('first round: favorite = 2, underdog = 3', () => {
  const p = byName(S.standings({ ...base, games: r1, entries }));
  assert.equal(p.Alice.points, 5);   // tex 2 + ind 3
  assert.equal(p.Bob.points, 3);     // ttu 3
  assert.equal(p.Dan.points, 2);     // tenn 2
  assert.equal(p.Cara.points, 0);
});

test('first round: max possible assumes win-out with bonuses', () => {
  const p = byName(S.standings({ ...base, games: r1, entries }));
  // Bob: 3 now + ttu QF 6 + SF 9 + F 15
  assert.equal(p.Bob.maxPossible, 33);
  assert.deepEqual(p.Bob.alive, ['ttu']);
  assert.equal(p.Dan.bestRank, 1);
});

test('first round: QF teams resolve from winners', () => {
  const st = S.standings({ ...base, games: r1, entries });
  const qf = Object.fromEntries(st.resolved.filter(g => g.round === 'QF').map(g => [g.id, g.teams]));
  assert.deepEqual(qf['QF-1'], ['ind', 'uga']);
  assert.deepEqual(qf['QF-2'], ['ttu', 'utah']);
  assert.deepEqual(qf['QF-3'], ['tenn', 'nd']);
  assert.deepEqual(qf['QF-4'], ['tex', 'wake']);
});

// Through the semis.
const sf = clone(r1);
setGame(sf, 'QF-1', 'uga', 14, { uga: 38, ind: 20 });
setGame(sf, 'QF-2', null, null, { ttu: 24, utah: 21 });     // no line entered -> no bonus
setGame(sf, 'QF-3', 'nd', 6, { nd: 28, tenn: 17 });
setGame(sf, 'QF-4', 'tex', 3, { tex: 27, wake: 10 });
setGame(sf, 'SF-1', 'uga', 4, { uga: 30, tex: 23 });
setGame(sf, 'SF-2', 'nd', 7, { nd: 34, ttu: 13 });

test('before the final: eliminated player cannot win, max = current', () => {
  const p = byName(S.standings({ ...base, games: sf, entries }));
  assert.equal(p.Alice.points, 9);   // tex 2+4, ind 3
  assert.equal(p.Alice.maxPossible, 9);
  assert.ok(p.Alice.bestRank > 1);
  assert.equal(p.Cara.bestRank, 1);
  assert.equal(p.Eve.bestRank, 1);
});

const fin = clone(sf);
setGame(fin, 'F', 'uga', 3, { nd: 28, uga: 24 });

test('final: underdog champion bonus, tiebreaker, payouts', () => {
  const st = S.standings({ ...base, games: fin, entries });
  const p = byName(st);
  assert.equal(st.finalTotal, 52);
  assert.equal(p.Eve.points, 25);    // nd 4 + 6 + 15
  assert.equal(p.Cara.points, 10);   // uga 4 + 6
  assert.equal(p.Frank.points, 10);
  assert.equal(p.Eve.rank, 1);
  assert.equal(p.Cara.rank, 2);      // tiebreak 50 is 2 off; Frank's 60 is 8 off
  assert.equal(p.Frank.rank, 3);
  assert.equal(p.Eve.payout, 100);   // $120 pot: 1st gets the rest
  assert.equal(p.Cara.payout, 20);   // 2nd gets their $20 back
  assert.equal(p.Frank.payout, 0);
  assert.ok(st.finished);
});

test('tied points before the final split the payout', () => {
  const p = byName(S.standings({ ...base, games: sf, entries }));
  // Eve 10, Cara 10, Frank 10 share places 1-3: (100 + 20 + 0) / 3
  assert.equal(p.Eve.rank, 1);
  assert.equal(p.Frank.rank, 1);
  assert.equal(p.Eve.payout, 40);
});

test('validation catches over-cap, unknown team, bad scores', () => {
  const games = clone(base.games);
  setGame(games, 'R1-A', 'uga', 3, { tex: 20, bsu: 20 });
  const issues = S.validate({ ...base, games, entries: [
    { name: 'Greedy', teams: ['uga', 'nd', 'tex', 'mia'], tiebreaker: 50 },
    { name: 'Typo', teams: ['georgia'] },
  ] });
  const text = issues.join('\n');
  assert.match(text, /Greedy: spent \$\d+, over the \$100 cap/);
  assert.match(text, /unknown team "georgia"/);
  assert.match(text, /Typo: no tiebreaker/);
  assert.match(text, /R1-A: scores are tied/);
  assert.match(text, /favorite "uga" isn't in this game/);
});

test('payout types: rest of pot, fixed amount, percentage', () => {
  assert.deepEqual(S.placeAmounts([{ rest: true }, { amount: 20 }], 140), [120, 20]);
  assert.deepEqual(S.placeAmounts([0.7, 0.3], 100), [70, 30]);
  assert.deepEqual(S.placeAmounts([{ pct: 0.5 }, { rest: true }, { amount: 10 }], 100), [50, 40, 10]);
});

test('pending roster (no teams yet) is not a data problem', () => {
  const pending = [{ name: 'Will', teams: [], tiebreaker: null }];
  assert.deepEqual(S.validate({ ...base, entries: pending }), []);
  assert.equal(S.standings({ ...base, entries: pending }).rows[0].points, 0);
});

console.log(`\n${passed} tests passed`);
