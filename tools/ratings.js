// Fits team ratings for the What-if page (data/ratings.json) from title odds and the real lines.
//   node tools/ratings.js                          refit from the title odds already in ratings.json
//   node tools/ratings.js '{"uga":"+100",...}'     use new title odds (every team still alive)
//   add --write to save; add --date 2026-12-20 to record when the odds were taken
// Rerun after new lines or new title odds. Teams joined by a real line keep that exact gap.
const fs = require('fs');
const path = require('path');
const Sim = require('../js/sim.js');

const dir = path.join(__dirname, '..', 'data');
const read = f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const config = read('config.json'), games = read('games.json'), teams = read('teams.json'), odds = read('odds.json');
const file = path.join(dir, 'ratings.json');
const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};

const args = process.argv.slice(2);
const write = args.includes('--write');
const dateArg = args.includes('--date') ? args[args.indexOf('--date') + 1] : null;
const json = args.find(a => a.trim().startsWith('{'));
const titleOdds = json ? JSON.parse(json) : current.titleOdds;
if (!titleOdds) throw new Error('No title odds: pass them as JSON');
const sd = odds.pricing.spreadSd;

const resolved = Sim.resolve(games);
const { ratings, fit, loss } = Sim.fitRatings(resolved, config, titleOdds, sd);
const name = id => teams.find(t => t.id === id).name;
const pc = x => (x * 100).toFixed(1) + '%';
console.log('Team          rating   title: book   model');
for (const t of Object.keys(ratings).sort((a, b) => ratings[b] - ratings[a]))
  console.log(`${name(t).padEnd(13)} ${ratings[t].toFixed(1).padStart(6)}   ${pc(fit[t].book).padStart(11)} ${pc(fit[t].model).padStart(7)}`);
console.log(`fit loss ${loss.toFixed(4)}`);

if (write) {
  const out = {
    _about: 'Team ratings in points for the What-if page. Gap between two teams = projected line. Made by tools/ratings.js from titleOdds and the real lines in games.json.',
    asOf: dateArg || current.asOf || null,
    spreadSd: sd,
    titleOdds,
    ratings,
  };
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
  console.log('Saved data/ratings.json');
}
