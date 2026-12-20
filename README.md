# CFPickem

A salary-cap pool for the 12-team College Football Playoff. It's a static site for GitHub Pages, with no build step and no logins.

## The game
- Each player has $100 to buy any set of the 12 teams. Prices come from the title odds.
- Owned teams score when they win: first round 2, QF 4, SF 6, title 10. An underdog win on the locked spread adds 50%.
- Rosters lock at the first kickoff. Tiebreaker: closest guess at the title game's total points.

## Updating data (all in `data/`)
| File | What to change |
|---|---|
| `config.json` | salary cap, round points, underdog bonus, lock time, `lastUpdated` |
| `teams.json` | Written by `node tools/price.js --write` (price, expPoints, titleProb). Can still be hand-edited. `oddsSource: "ESTIMATE"` shows an "est" tag |
| `odds.json` | Futures odds per team (reach semi / final / win title) plus pricing settings: field total, minimum price |
| `entries.json` | `{ "name": "Pat", "teams": ["uga", "tex"], "tiebreaker": 51 }` |
| `games.json` | Per game: `favorite` (team id) + `spread` (positive number, or `0` for a pick'em), and `scores` like `{ "tex": 31, "bsu": 17 }` |
| `ratings.json` | Team ratings for the What-if page. Gap between two teams = projected line for games with no line yet. Refit after new lines or title odds: `node tools/ratings.js '{"uga":"+100",...}' --date 2026-12-20 --write` (or with no odds, to refit from the saved ones) |

Teams in later-round games fill in automatically from `{"winnerOf": "..."}`, so you only enter scores and lines. Keep the game order: the order follows the bracket path, and feeder games come first.

If data is invalid (over the cap, unknown team id, tied score, favorite not in the game), the site shows a red banner listing the problems.

## Testing
```
node test/scoring.test.js
```
To preview locally, serve the folder with any static server (for example `npx serve`). The site can't load its data from `file://`.

## Deploying
Push to GitHub, then go to **Settings → Pages → Deploy from branch → `main` / root**.

## Themes
The site uses the **Broadcast** theme (`data-theme` on `<html>` in `index.html`). Add `?theme=<name>` to any URL to preview another one: `broadcast`, `clean`, `neural`, `lab`, `brutal`, `holo`, or `default` for the original look. Themes live in `css/themes.css`.

## Pricing
Prices follow each team's **expected points**: the chance it wins each round (first-round spreads in `games.json`, then futures in `odds.json`, adjusted to remove the sportsbook's cut) times that round's points. Each team's price is its share of all expected points, scaled so the field costs about $300, with a $4 minimum. Run `node tools/price.js` to preview and `node tools/price.js --write` to save.

## Releasing changes
When you change any file in `css/` or `js/`, bump the `?v=` date on the four `<link>`/`<script>` tags in `index.html`. Phones then download the new files instead of using an old saved copy. The `data/*.json` files are always fetched fresh, so score and pick updates don't need this.
