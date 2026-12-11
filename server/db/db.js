import Database from 'better-sqlite3';
import { readFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const dbPath = process.env.DB_PATH || join(__dirname, '..', 'data', 'hexqz.sqlite');
mkdirSync(dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const schema = readFileSync(join(__dirname, 'schema.sql'), 'utf-8');
db.exec(schema);

// Added columns, checked explicitly instead of swallowing every ALTER error
// (issue #27) — a typo or a real constraint failure now surfaces instead of
// being silently ignored alongside "column already exists".
function ensureColumn(table, column, definition) {
  const exists = db.pragma(`table_info(${table})`).some(c => c.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

ensureColumn('quiz', 'archived', 'INTEGER DEFAULT 0');
ensureColumn('quiz', 'light_mode', 'INTEGER DEFAULT 0');
ensureColumn('quiz', 'answer_time_seconds', 'INTEGER DEFAULT 30');
ensureColumn('quiz', 'scoreboard_pause_seconds', 'INTEGER DEFAULT 10');
ensureColumn('quiz', 'hide_scores_until_end', 'INTEGER DEFAULT 0');
ensureColumn('quiz', 'show_scoreboard', 'INTEGER DEFAULT 1');
ensureColumn('quiz', 'cover_image_url', 'TEXT');
ensureColumn('quiz', 'cover_text', 'TEXT');
// Per-quiz pacing between questions (seconds); NULL means the engine default.
ensureColumn('quiz', 'get_ready_seconds', 'INTEGER');
ensureColumn('quiz', 'reveal_seconds', 'INTEGER');
ensureColumn('quiz', 'winner_seconds', 'INTEGER');
ensureColumn('session', 'auto_mode', 'INTEGER DEFAULT 0');
// Pause (seconds) before auto-advance moves on from waiting_for_continue.
ensureColumn('session', 'auto_advance_seconds', 'INTEGER DEFAULT 3');
ensureColumn('session', 'answer_time_seconds', 'INTEGER');
ensureColumn('session', 'scoreboard_pause_seconds', 'INTEGER DEFAULT 10');
ensureColumn('session', 'question_started_at', 'INTEGER');
ensureColumn('session', 'current_phase', "TEXT DEFAULT 'waiting'");
ensureColumn('response', 'response_time_ms', 'INTEGER');
ensureColumn('response', 'selected_answer_ids', 'TEXT');
ensureColumn('participant', 'secret', 'TEXT');

// Migration: ON DELETE rules on participant/response (issue #18).
// SQLite cannot ALTER a foreign key, so tables created before the rules
// existed are rebuilt once. Detected via PRAGMA foreign_key_list.
function hasOnDelete(table, refTable, action) {
  return db.pragma(`foreign_key_list(${table})`).some(fk => fk.table === refTable && fk.on_delete === action);
}

if (!hasOnDelete('response', 'question', 'CASCADE') || !hasOnDelete('participant', 'session', 'CASCADE')) {
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    db.exec(`
      CREATE TABLE participant_new (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        display_name TEXT NOT NULL,
        team_name TEXT,
        score INTEGER NOT NULL DEFAULT 0,
        secret TEXT
      );
      INSERT INTO participant_new (id, session_id, display_name, team_name, score, secret)
        SELECT id, session_id, display_name, team_name, score, secret FROM participant;
      DROP TABLE participant;
      ALTER TABLE participant_new RENAME TO participant;

      CREATE TABLE response_new (
        id TEXT PRIMARY KEY,
        participant_id TEXT NOT NULL REFERENCES participant(id) ON DELETE CASCADE,
        question_id TEXT NOT NULL REFERENCES question(id) ON DELETE CASCADE,
        answer_id TEXT REFERENCES answer(id) ON DELETE SET NULL,
        text_answer TEXT,
        is_correct INTEGER NOT NULL DEFAULT 0,
        points_awarded INTEGER NOT NULL DEFAULT 0,
        reviewed INTEGER NOT NULL DEFAULT 0,
        answered_at INTEGER DEFAULT (unixepoch()),
        response_time_ms INTEGER,
        selected_answer_ids TEXT,
        UNIQUE(participant_id, question_id)
      );
      INSERT INTO response_new (id, participant_id, question_id, answer_id, text_answer, is_correct, points_awarded, reviewed, answered_at, response_time_ms, selected_answer_ids)
        SELECT id, participant_id, question_id, answer_id, text_answer, is_correct, points_awarded, reviewed, answered_at, response_time_ms, selected_answer_ids FROM response;
      DROP TABLE response;
      ALTER TABLE response_new RENAME TO response;
    `);
  })();
  db.pragma('foreign_keys = ON');
  console.log('[DB] Migrated participant/response tables to ON DELETE rules');
}

// Scoring modes (issue #42). quiz.scoring_mode NULL = derive per session
// (timed -> kahoot, untimed -> classic). The session freezes its mode when it
// starts so editing the quiz mid-game cannot mix two scales. Added after the
// table rebuild above so that rebuild cannot drop them.
ensureColumn('quiz', 'scoring_mode', 'TEXT');
ensureColumn('session', 'scoring_mode', 'TEXT');
// The part of points_awarded that is the fastest-answer bonus (bonus mode).
ensureColumn('response', 'bonus_points', 'INTEGER NOT NULL DEFAULT 0');

export default db;
