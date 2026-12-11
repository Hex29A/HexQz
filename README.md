<p align="center"><img src="client/public/icon-512.png" width="128" alt="hexqz icon"></p>

# hexqz

Real-time quiz platform. Create quizzes, control the pace, players join via QR code on their phones. No accounts needed.

## Features

- **Admin-paced or Auto-mode** — host controls when to advance, or let the quiz run automatically
- **Scoring modes** — pick per quiz: *classic* (1 point per correct answer, ties broken by total response time), *bonus* (3 points, +1 for the fastest correct answer) or *kahoot* (500–1000 points, faster is more). Players see "+X" after every question and the big screen shows the rule while players join
- **QR code join** — participants scan QR and go straight to name entry (no manual code needed)
- **Multiple question types** — single/multiple choice, true/false, free text, numeric, estimation, multi-part
- **Team support** — optional team names for group play
- **Live scoreboard** — animated scoreboard between questions with round winner highlight and medals; can be turned off per quiz so standings stay secret until the end
- **Display View** — dedicated projector/big-screen view at `/display/:sessionId` for showing questions and scores
- **Get Ready countdown** — countdown before each question (5 s by default, configurable per quiz); the next question's image is preloaded on phones during it
- **Configurable pacing** — per-quiz seconds for the get ready, correct answer and round winner screens
- **One-tap answers** — single choice and true/false send on tap; tapping another option changes the answer while time remains
- **Quiz cover** — optional image and text shown on the big screen next to the join QR code, and in the players' lobby
- **Timer bar** — visual countdown in player and display views
- **Early close** — question closes immediately when all players have answered
- **Expandable results** — tap any player on the results page to see their answers per question (correct/wrong/points)
- **Self-healing connections** — survives WiFi drops, backgrounded tabs, network switches
- **Themed quizzes** — 10 preset themes with dark/light mode, or custom accent color
- **Per-quiz branding** — custom colors and logos per quiz
- **Lightweight images** — uploads are resized in the browser (max 1920 px, WebP) so guests on party wifi load them fast
- **Session naming** — optional name when creating sessions
- **Session history** — view past results, export as CSV
- **Multi-quiz** — run multiple quizzes simultaneously
- **Version tracking** — build hash shown in admin dashboard footer for easy deploy verification

## Screenshots

Click a picture to see it full size.

<table>
<tr><td align="center"><a href="docs/screenshots/1-display-lobby.png"><img src="docs/screenshots/1-display-lobby.png" width="260" alt="Big screen: join by QR code"></a><br><sub>Big screen: join by QR code</sub></td><td align="center"><a href="docs/screenshots/2-display-question.png"><img src="docs/screenshots/2-display-question.png" width="260" alt="Big screen: question and timer"></a><br><sub>Big screen: question and timer</sub></td><td align="center"><a href="docs/screenshots/3-display-scoreboard.png"><img src="docs/screenshots/3-display-scoreboard.png" width="260" alt="Big screen: scoreboard"></a><br><sub>Big screen: scoreboard</sub></td></tr>
<tr><td align="center"><a href="docs/screenshots/4-phone-lobby.png"><img src="docs/screenshots/4-phone-lobby.png" width="150" alt="Phone: lobby"></a><br><sub>Phone: lobby</sub></td><td align="center"><a href="docs/screenshots/5-phone-question.png"><img src="docs/screenshots/5-phone-question.png" width="150" alt="Phone: answering"></a><br><sub>Phone: answering</sub></td><td align="center"><a href="docs/screenshots/6-phone-winner.png"><img src="docs/screenshots/6-phone-winner.png" width="150" alt="Phone: fastest answer"></a><br><sub>Phone: fastest answer</sub></td></tr>
<tr><td align="center"><a href="docs/screenshots/7-admin-quiz.png"><img src="docs/screenshots/7-admin-quiz.png" width="260" alt="Admin: quiz editor"></a><br><sub>Admin: quiz editor</sub></td><td align="center"><a href="docs/screenshots/8-results.png"><img src="docs/screenshots/8-results.png" width="260" alt="Results with answers per player"></a><br><sub>Results with answers per player</sub></td><td></td></tr>
</table>

## Quick Start

```bash
git clone https://github.com/Hex29A/HexQz.git
cd HexQz
cp .env.example .env
# Edit .env — at minimum set ADMIN_SECRET
docker compose up -d
```

Open `http://localhost:3042` — that's it.

## Running with Dockge

[Dockge](https://github.com/louislam/dockge) is a self-hosted Docker Compose manager with a web UI.

### Option A: Pre-built image (recommended)

Uses the auto-built image from GitHub Container Registry. Supports Dockge's **Update** button.

1. In Dockge, click **"+ Compose"**
2. Name it `hexqz`
3. Paste this compose file:

```yaml
services:
  quiz:
    image: ghcr.io/hex29a/hexqz:latest
    ports:
      - "3042:3042"
    volumes:
      - ./data:/app/data
      - ./uploads:/app/uploads
    environment:
      - NODE_ENV=production
      - PORT=3042
      - DB_PATH=/app/data/hexqz.sqlite
      - BASE_URL=https://your-domain.com
      - ADMIN_SECRET=change-me-to-something-secret
    restart: unless-stopped
```

4. Edit the environment variables (at minimum `ADMIN_SECRET` and `BASE_URL`)
5. Click **Deploy**

To update: click the **Update** button in Dockge — it pulls the latest image automatically.

> **Note:** The GHCR package may default to private. If Dockge can't pull the image, go to GitHub → Your profile → Packages → hexqz → Package settings → Change visibility to **Public**.

### Option B: Build from source

Clone the repo into your Dockge stacks directory:

```bash
cd /opt/stacks
git clone https://github.com/Hex29A/HexQz.git hexqz
cd hexqz
cp .env.example .env
# Edit .env — set ADMIN_SECRET and BASE_URL
```

To update: `git pull && docker compose up -d --build` in the stack directory.

## How It Works

1. Admin opens `/admin`, logs in, creates a quiz with questions
2. Admin starts a session → gets a join code and QR code
3. Participants scan QR or enter the 6-character code at the root URL
4. They enter a display name (and optional team) → land in the lobby, which shows the quiz cover
5. Admin clicks "Start" → "Get Ready!" countdown (phones preload the question image meanwhile)
6. Question appears on all screens with a timer bar counting down
7. Players answer → points awarded based on speed (faster = more points)
8. After time expires (or all players answer), correct answer is revealed
9. Round result shows the round winner, then the live scoreboard with medals (skipped if the quiz has the scoreboard turned off)
10. Admin clicks "Continue" (or auto-mode advances automatically) → next question
11. After the last question, the final results screen shows with winner animation

## Quiz Settings

Set per quiz on its admin page (`/admin/:adminToken`):

| Setting | Default | Effect |
|---|---|---|
| Scores after each question / hidden until end | after each | Hidden: no reveal, round winner or scoreboard until the final results |
| Show scoreboard between questions | on | Off: correct answer and round winner still show, the running standings do not |
| Pacing: get ready / correct answer / round winner | 5 / 5 / 4 s | How long each screen stays up between questions (2–30 s) |
| Cover | none | Image and text on the display's waiting screen and in the players' lobby |

Answer time and auto-advance are chosen per session when it is created.

**Auto-advance** lets a quiz run without a host at the controls: once a question's results have been shown, the session moves on to the next question by itself after a short pause (default 3 s, 1–30 s), through the usual get ready countdown. A question still closes early when everyone has answered, so with answer time off or on the quiz keeps its own rhythm. Tick *Auto-advance* when creating the session, or toggle it on the host screen before or during the quiz (the host's Continue button keeps working either way). The API is `POST /api/session/:id/auto-advance` with `{ "enabled": true, "seconds": 3 }` and the host's `X-Admin-Token`; `autoAdvance` and `autoAdvanceSeconds` are part of the session state.

### Scoring

Response time is measured on the server, from the moment the question is sent until the answer arrives. Points fall linearly from 1000 to 0 over the answer time, so on a 10-second question one second of delay costs 100 points. Changing an answer re-times it. Question images are preloaded during the get ready countdown so a slow download does not count against the player.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3042` | Server port |
| `BASE_URL` | auto-detected | Public URL for QR codes (set when behind reverse proxy) |
| `ADMIN_SECRET` | — | **Required.** Master password for `/admin` dashboard, quiz creation and uploads. The server refuses to start in production without it. Login sets a random session cookie (24 h); `POST /api/admin/logout` revokes it. |
| `UPLOADS_DIR` | `<server>/uploads` (`/app/uploads` in Docker) | Where uploaded images are stored and served from |
| `SEED_DEMO` | — | Set to `true` to seed the demo quiz on first start (always seeded in `NODE_ENV=development`). |
| `DB_PATH` | `data/hexqz.sqlite` | SQLite database file path |

## Question Types

| Type | Description |
|---|---|
| Single Choice | Tap one answer (A/B/C/D); it is sent immediately and can be changed by tapping another. Points based on speed. |
| Multiple Choice | Select multiple answers + submit. Points based on speed if all correct. |
| True / False | Two buttons, sent on tap like single choice. Points based on speed if correct. |
| Free Text | Text input, auto-matched case-insensitively against accepted answers. |
| Numeric | Number input, correct if within ±tolerance. |
| Estimation | Number input, ranked by proximity to correct value. Timed: 1000/800/600/500/400 by closeness (+200 for exact). Untimed: 1 point to the closest (ties share). |
| Multi-Part | Multiple fields (e.g. Artist + Song), scored per part. |

## Updating

When a commit is pushed to `main`, GitHub Actions builds a multi-arch Docker image (amd64 + arm64) and pushes it to `ghcr.io/hex29a/hexqz:latest`.

- **Dockge (image mode)**: Click the **Update** button to pull the latest image, then restart.
- **Docker CLI**: `docker compose pull && docker compose up -d`
- **Verify**: After updating, check the admin dashboard (`/admin`) — the build hash is shown in the bottom-right corner.

## Development

```bash
make dev
```

Runs server (with hot reload) and client (Vite dev server) in parallel.

## Stress Testing

A Docker-based stress testing tool is included in `stress-test/`. See [stress-test/README.md](stress-test/README.md) for details.

```bash
cd stress-test
./run-test.sh 100  # Simulate 100 concurrent players
```

## Tech Stack

- **Backend**: Node.js + Express + Socket.io
- **Database**: SQLite (better-sqlite3)
- **Frontend**: React + Vite + Tailwind CSS
- **Deployment**: Docker

## License

MIT
