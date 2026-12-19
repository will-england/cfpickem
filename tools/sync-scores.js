// Saves final scores from ESPN into data/games.json. Run: node tools/sync-scores.js
// The "Sync scores" GitHub Action runs this every 10 minutes and commits any change.
// It only fills in games with no score yet, and skips a game with no line on file, because
// the underdog bonus needs the line: the commissioner adds the line, and the next run saves it.
const fs = require('fs');
const path = require('path');
const Live = require('../js/live.js');
const Scoring = require('../js/scoring.js');

const dir = path.join(__dirname, '..', 'data');
const read = f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const games = read('games.json'), teams = read('teams.json'), config = read('config.json');

(async () => {
  const watch = Live.watchList(games);
  if (!watch.length) return console.log('No games to check.');
  const events = await Live.fetchEvents([...new Set(watch.map(g => Live.etDate(g.kickoff)))]);
  const m = Live.merge(games, teams, events);

  const saved = [];
  for (const id of m.finals) {
    const g = games.find(x => x.id === id), done = m.games.find(x => x.id === id);
    if (!g.favorite && g.spread !== 0) { console.log(`${id}: final, but no line on file. Skipped.`); continue; }
    const teamsNow = Scoring.resolveGames(games).find(x => x.id === id).teams;
    if (!teamsNow.every(t => t && t in done.scores)) { console.log(`${id}: an earlier game isn't saved yet. Skipped.`); continue; }
    g.scores = done.scores;
    // A saved final can fill the next round's slot, so later finals in this run still match.
    saved.push(`${id}: ${Object.entries(done.scores).map(([t, s]) => `${teams.find(x => x.id === t).name} ${s}`).join(', ')}`);
  }
  for (const [id, l] of Object.entries(m.live)) console.log(`${id}: in progress (${l.detail})`);
  if (!saved.length) return console.log('No new finals.');

  fs.writeFileSync(path.join(dir, 'games.json'), '[\n' + games.map(g => '  ' + JSON.stringify(g)).join(',\n') + '\n]\n');
  config.lastUpdated = Live.etDate(new Date().toISOString()).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config, null, 2) + '\n');
  const msg = `Final scores from ESPN\n\n${saved.join('\n')}\n`;
  console.log(msg);
  if (process.env.RUNNER_TEMP) fs.writeFileSync(process.env.RUNNER_TEMP + '/commit-msg.txt', msg);
})().catch(err => { console.error(err); process.exit(1); });
