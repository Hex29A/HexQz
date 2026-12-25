# Changelog

Notable changes, newest first. Dates are deploy dates.

## 2026-12-25

- **Host and editor views on iPhone** (#55) — the quiz editor and the host control panel no longer scroll sideways on a 390 px screen: the theme row, the title row, the control panel banner and the lobby buttons wrap. Text fields are 16 px on narrow screens so iOS does not zoom in on focus, and the small buttons (Archive, Delete, Edit, Results, "×", "+ Add answer" and friends) are at least 40 px high, with Delete set apart from its neighbours. Screens 640 px and wider look as before. `npm run test:layout` in `client` checks this in WebKit (needs Playwright installed and a built client).

## 2026-12-11

- **Scoring modes per quiz** (#42) — a new `quiz.scoring_mode` (admin page, *Scoring*): **classic** (default for new quizzes) pays 1 point per correct answer and breaks ties on the lowest total response time over correct answers; **bonus** pays 3 points plus 1 for the fastest correct answer on each question (shared on an exact tie); **kahoot** pays 500 + 500 × (1 − t/T) for a correct answer, so it never drops below 500 (the old scale went down to 0 at the time limit). Estimation questions place answers by distance with dense ranking (equal distance = same place): classic 1 for the closest, bonus 3/2/1, kahoot 1000/600/300, everyone else 0, with no extra for an exact hit. multi_part pays the share of right parts times the mode's correct score (classic can therefore store halves, so scores are rounded to cents on every write). Untimed sessions have no speed part: classic 1, bonus 3, kahoot 500.
  - Existing quizzes keep `scoring_mode` NULL, which derives the mode per session (timed → kahoot, untimed → classic). The mode is frozen on the session when it starts, so editing the quiz mid-game cannot mix scales.
  - The bonus is computed when the question closes and is recomputed rather than stacked, so it is idempotent and follows a host override (ruling the fastest answer wrong moves the bonus to the next one). New column `response.bonus_points` records the bonus part of `points_awarded`.
  - Players see "+X" after each question (`questionPoints` in `session:correct_answer`, `session:scores` and the polled state); the lobby and the big screen show a one-line rule. Results and CSV keep their format.
  - Estimation scoring in classic untimed matches before; timed estimation sessions of new quizzes now score classic instead of the 1000/800/600 table.

## 2026-12-09

- **Client dependency security update** — closes the three high-severity Dependabot alerts in the client: React Router 7.18.4 → 7.18.7 (two advisories) and `ws` → 8.23.1 (unbounded automatic pong responses). `socket.io-client` pins `ws` to `~8.21`, so an `overrides` entry forces the patched version; the browser build uses the native WebSocket and never bundles `ws`. `npm audit` reports 0 vulnerabilities, the client builds and the server test suite passes.
- **Auto-advance** — the README promised an auto-mode, but nothing ever switched it on and the engine waited in `waiting_for_continue` until the host pressed Continue. A session can now have auto-advance: after each question's results it moves on to the next question by itself after a configurable pause (default 3 s). Chosen in the new-session dialog or toggled on the host screen before or during the quiz; the Continue button still works. Stored in `session.auto_mode` and the new `session.auto_advance_seconds`, and re-armed after a server restart.
- **Server dependency security update** — closes the high-severity `engine.io` Dependabot alert by moving the lockfile to engine.io 6.6.13, and the related `ws` advisory (unbounded automatic pong responses) via `ws` 8.23.1 and socket.io-adapter 2.5.9. Lockfile-only change, no code changes; `npm audit --omit=dev` reports 0 vulnerabilities and the server test suite passes.

## 2026-10-18

- **Dependency security update** — closes all 8 Dependabot alerts in the client: Vite 5 → 6.4, React Router 6 → 7.18 (the app only uses `Routes`, `useParams`, `useNavigate` and `useSearchParams`, which work the same in v7), `npm audit fix` for `source-map-js` and friends, and an override that pins `postcss-selector-parser` to 7.1.6 so Tailwind 3 doesn't have to become Tailwind 4. One build-time `braces` advisory stays open because no fixed version exists yet.

## 2026-10-17

- **Estimation scoring in untimed sessions** — untimed sessions give 1 point per correct answer, but estimation questions still handed out the 1000/800/600 ranking table (plus 200 for an exact hit), so three estimation questions decided a whole 24-question party quiz. In untimed sessions only the closest answer now scores, 1 point, and ties all get it. Timed sessions keep the ranking table.

## 2026-10-16

- **Stale round champion fix** — the phone and big screen cleared the "Question Champion" box only when a new champion arrived, so after a question nobody got right the previous question's winner showed again and looked like a correct answer. A new question now clears it, and the round winner event sets it.
- **App icon** — gold enamel hexagon with a question mark, matching the Hex29A app family: `favicon.svg`, 192/512 PNG icons and an opaque 180 px `apple-touch-icon.png` for iOS home screens.
- **Lobby cover** — the players' lobby shows the quiz cover image and text and greets the player by name.
- **Image shrinking** — admin uploads are resized in the browser to at most 1920 px and saved as WebP (keeps transparency for logos). A 2.6 MB photo becomes about 200 kB, which matters on crowded party wifi.
- **Upload fix** — uploads from a quiz admin page send the quiz admin token, so they no longer require the admin login cookie.
- **One-tap answers** — single choice and true/false answers are sent on tap; the Submit and Change answer buttons are gone for those types. Tapping another option changes the answer while time remains (and re-times it). Multiple choice, text and multi-part keep the Submit button.
- **Configurable pacing** — per-quiz seconds for the get ready, correct answer and round winner screens (2–30 s, defaults 5/5/4) in a new Pacing box on the admin page. Stored in `quiz.get_ready_seconds`, `reveal_seconds` and `winner_seconds`; NULL falls back to the engine defaults.
- **Image preload** — `session:get_ready` (and the polled state during get ready) carries `preloadImageUrl`, so phones cache the question image before the speed-scored answer clock starts.
- **Shorter round winner** — the round winner splash shows for 4 s instead of 10.
- **Quiz cover on the display** — optional image and text per quiz on the big screen's waiting view, with the QR code in its own column so the image is never covered.
- **Scoreboard toggle** — "Show scoreboard between questions" (default on). When off, the correct answer and round winner still show, but the running standings are skipped and left out of the polled state until the quiz ends.
