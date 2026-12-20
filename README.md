# CFPickem

A salary-cap pool for the 12-team College Football Playoff. It's a static site for GitHub Pages, with no build step and no logins. Live at https://will-england.github.io/cfpickem/.

## The game
- Each player has $100 to buy any set of the 12 teams. Prices come from each team's expected points (see Pricing).
- Owned teams score when they win: first round 2, QF 4, SF 6, title 10. An underdog win on the locked spread adds 50%.
- Rosters lock at `lockTime` in `config.json`. Tiebreaker: closest guess at the title game's total points.

## Pages
| Tab | What it shows |
|---|---|
| Standings | Points, Max (most points still possible) and teams alive. While games are on: a "Live from ESPN" box and a **Proj** column (points if the current scores hold) |
| Bracket | Every game with lines, scores, owners, and live score and win chance. "Win chances & points" opens the game page |
| Game page (`#/game/<id>`) | Score, each team's win chance (ESPN live, ESPN pregame predictor, or the line), a play-by-play win-probability chart, points at stake per team and expected points per player |
| Picks | Grid of who owns each team |
| What-if | Pick winners for the games left and see each player's expected points, range and chance of 1st |
| Market / Build / Rules | Team prices, roster builder, rules |

Before the lock, rosters are hidden: the site shows who has sent one in, not the picks. Set `"revealRosters": true` in `config.json` to show them early.

## Updating data (all in `data/`)
| File | What to change |
|---|---|
| `config.json` | Salary cap, round points, underdog bonus, `lockTime`, optional `revealRosters`, `lastUpdated` |
| `teams.json` | Written by `node tools/price.js --write` (price, expPoints, titleProb). `espn` is the team's ESPN id, used to match live scores. `oddsSource: "ESTIMATE"` shows an "est" tag |
| `odds.json` | Futures odds per team (reach semi / final / win title) plus pricing settings: field total, minimum price, `spreadSd` |
| `entries.json` | `{ "name": "Pat", "teams": ["uga", "tex"], "tiebreaker": 51 }` |
| `games.json` | Per game: `favorite` (team id) + `spread` (positive number, or `0` for a pick'em), and `scores` like `{ "tex": 31, "bsu": 17 }` |
| `ratings.json` | Team ratings for the What-if page. The gap between two teams is the projected line for games with no line yet. Refit after new lines or title odds (see below) |

Teams in later-round games fill in automatically from `{"winnerOf": "..."}`, so you only enter scores and lines. Keep the game order: it follows the bracket path, with feeder games first.

If data is invalid (over the cap, unknown team id, tied score, favorite not in the game), the site shows a red banner listing the problems.

### Lines
Enter each game's line before kickoff. The underdog bonus uses the line in `games.json`, and the score sync won't save a final for a game with no line.

### Scores
- **Automatic:** the **Sync scores** GitHub Action (`.github/workflows/sync-scores.yml`) runs every 10 minutes. It runs `tools/sync-scores.js`, which saves new ESPN finals to `games.json`, runs the tests, and pushes. It skips games with no line and games whose earlier round isn't saved. To start it by hand, use Actions → Sync scores → Run workflow. Because it pushes to `main`, `git pull` before editing data.
- **On the site:** browsers ask ESPN's public scoreboard every minute while a game is on. ESPN finals count right away, marked "Final (unofficial)" until the sync saves them.
- **By hand:** still works. A saved score is never overwritten.

### What-if ratings
```
node tools/ratings.js '{"uga":"+100","nd":"+320",...}' --date 2026-12-20 --write
node tools/ratings.js --write        # refit from the title odds already saved, e.g. after new lines
```
Give title odds for every team still alive. Teams joined by a real line keep that exact gap. The fit sets how the groups compare, to match the odds after removing the sportsbook's cut.

## Models
- **Win chance from a line:** Normal CDF(spread / `spreadSd`), with `spreadSd` = 15. Pricing, game pages and What-if all use it.
- **Game pages:** during a game, ESPN's live win probability. Before it, ESPN's Matchup Predictor, falling back to the line. With no line yet, the team with the lower chance counts as the likely underdog, marked "dog?"; scoring always uses the real line.
- **What-if** (`js/sim.js`): enumerates every remaining outcome exactly (at most 2^11). It uses real lines where set, lines projected from `ratings.json` otherwise, and ESPN's live chance for games in progress. Ties for 1st are split evenly, since the tiebreaker can't be projected.

## Pricing
Prices follow each team's **expected points**: the chance it wins each round (first-round spreads in `games.json`, then futures in `odds.json`, adjusted to remove the sportsbook's cut) times that round's points. Each team's price is its share of all expected points, scaled so the field costs about $300, with a $4 minimum. Run `node tools/price.js` to preview and `node tools/price.js --write` to save.

## Testing
```
node test/scoring.test.js
```
Covers scoring, validation of the real data, What-if probabilities (they sum to 1 for any picks), pick handling, a hand-checked scenario, and that ratings keep every real line's gap.

To preview locally, serve the folder with any static server (for example `npx serve`). The site can't load its data from `file://`.

## Deploying
Push to GitHub, then go to **Settings → Pages → Deploy from branch → `main` / root**.

## Themes
The site uses the **Broadcast** theme (`data-theme` on `<html>` in `index.html`). Add `?theme=<name>` to any URL to preview another one: `broadcast`, `clean`, `neural`, `lab`, `brutal`, `holo`, or `default` for the original look. Themes live in `css/themes.css`.

## Releasing changes
When you change any file in `css/` or `js/`, bump the `?v=` date on every `<link>`/`<script>` tag in `index.html` (two stylesheets, four scripts). Phones then download the new files instead of using an old saved copy. The `data/*.json` files are always fetched fresh, so score and pick updates don't need this.
