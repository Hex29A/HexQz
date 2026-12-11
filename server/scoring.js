// Scoring modes (issue #42). One place for every point value in the game:
// the answer route, the host override, estimation placement and the speed
// bonus all go through here, so a mode cannot be half applied.
//
//   classic  correct = 1; ties on the final score are broken by the lowest
//            total response time over correct answers.
//   bonus    correct = 3, the fastest correct answer on a question +1
//            (shared on an exact tie).
//   kahoot   correct = 500 + 500 * (1 - t / T) within the time limit, so a
//            correct answer never scores below 500.
//
// Untimed sessions have no speed component: classic 1, bonus 3, kahoot 500.
import db from './db/db.js';

export const SCORING_MODES = ['classic', 'bonus', 'kahoot'];

// Estimation questions: points by distance place (dense ranking, equal
// distance = same place); everyone further down scores 0.
export const ESTIMATION_TABLES = {
  classic: [1],
  bonus: [3, 2, 1],
  kahoot: [1000, 600, 300]
};

export const BONUS_CORRECT = 3;
export const BONUS_FASTEST = 1;
export const KAHOOT_BASE = 500;

// Stored scores can be fractional (a partly right multi_part answer in
// classic mode), so every write rounds to cents and never drifts.
export const round2 = (n) => Math.round(n * 100) / 100;

// NULL on the quiz means "derive per session": timed -> kahoot, untimed ->
// classic, so quizzes that existed before the modes keep their character.
export function derivedMode(session) {
  return session?.answer_time_seconds ? 'kahoot' : 'classic';
}

// The mode of a session: the one frozen at start, else the quiz setting,
// else derived. `quiz` is optional (loaded when the session lacks a frozen mode).
export function sessionMode(session, quiz) {
  if (!session) return 'classic';
  if (SCORING_MODES.includes(session.scoring_mode)) return session.scoring_mode;
  const q = quiz || db.prepare('SELECT scoring_mode FROM quiz WHERE id = ?').get(session.quiz_id);
  if (q && SCORING_MODES.includes(q.scoring_mode)) return q.scoring_mode;
  return derivedMode(session);
}

export function modeForSessionId(sessionId) {
  const session = db.prepare('SELECT * FROM session WHERE id = ?').get(sessionId);
  return sessionMode(session);
}

// Points for a fully correct answer.
export function correctPoints(mode, responseTimeMs, answerSeconds) {
  if (mode === 'classic') return 1;
  if (mode === 'bonus') return BONUS_CORRECT;
  // kahoot
  if (!answerSeconds || !Number.isFinite(responseTimeMs) || responseTimeMs < 0) return KAHOOT_BASE;
  const limitMs = answerSeconds * 1000;
  const t = Math.min(responseTimeMs, limitMs); // clock skew past the limit still counts as "within"
  return KAHOOT_BASE + Math.round(KAHOOT_BASE * (1 - t / limitMs));
}

// multi_part: the share of parts that are right times the mode's correct score.
export function partialPoints(mode, responseTimeMs, answerSeconds, matched, total) {
  if (!total || matched <= 0) return 0;
  return round2(correctPoints(mode, responseTimeMs, answerSeconds) * (matched / total));
}

export function addScore(participantId, delta) {
  if (!delta) return;
  db.prepare('UPDATE participant SET score = ROUND(score + ?, 2) WHERE id = ?').run(delta, participantId);
}

// ORDER BY for standings. Classic breaks ties on the lowest total response
// time over correct answers; the other modes keep score-only ordering.
export function standingsOrder(mode, alias = 'participant') {
  if (mode !== 'classic') return `ORDER BY ${alias}.score DESC`;
  return `ORDER BY ${alias}.score DESC, (
    SELECT COALESCE(SUM(r.response_time_ms), 0) FROM response r
    WHERE r.participant_id = ${alias}.id AND r.is_correct = 1
  ) ASC`;
}

// Dense ranking on distance: equal distances share a place.
export function denseRanks(distances) {
  const rounded = distances.map(d => Math.round(d * 1e6) / 1e6);
  const places = [...new Set(rounded)].sort((a, b) => a - b);
  return rounded.map(d => places.indexOf(d));
}

// Bonus mode: +1 to the fastest correct answer(s) of a closed question.
// Recomputed from scratch each time (strip the old bonus, award again), so it
// is idempotent for the same session and also correct after a host override.
export const applyFastestBonus = db.transaction((question, sessionId) => {
  const session = db.prepare('SELECT * FROM session WHERE id = ?').get(sessionId);
  if (!session || sessionMode(session) !== 'bonus' || !session.answer_time_seconds) return;
  if (question.type === 'estimation') return; // placed by distance instead

  const rows = db.prepare(`
    SELECT r.id, r.participant_id, r.is_correct, r.points_awarded, r.bonus_points, r.response_time_ms
    FROM response r JOIN participant p ON p.id = r.participant_id
    WHERE r.question_id = ? AND p.session_id = ?
  `).all(question.id, sessionId);

  const setPoints = db.prepare('UPDATE response SET points_awarded = ?, bonus_points = ? WHERE id = ?');
  for (const r of rows) {
    if (r.bonus_points > 0) {
      setPoints.run(round2(r.points_awarded - r.bonus_points), 0, r.id);
      addScore(r.participant_id, -r.bonus_points);
      r.points_awarded = round2(r.points_awarded - r.bonus_points);
    }
  }

  const timed = rows.filter(r => r.is_correct && Number.isFinite(r.response_time_ms) && r.response_time_ms >= 0);
  if (timed.length === 0) return;
  const fastest = Math.min(...timed.map(r => r.response_time_ms));
  for (const r of timed.filter(x => x.response_time_ms === fastest)) {
    setPoints.run(round2(r.points_awarded + BONUS_FASTEST), BONUS_FASTEST, r.id);
    addScore(r.participant_id, BONUS_FASTEST);
  }
});

// What each participant got on a question ("+X" on the phones).
export function questionPoints(questionId, sessionId) {
  const rows = db.prepare(`
    SELECT r.participant_id, r.points_awarded FROM response r
    JOIN participant p ON p.id = r.participant_id
    WHERE r.question_id = ? AND p.session_id = ?
  `).all(questionId, sessionId);
  return Object.fromEntries(rows.map(r => [r.participant_id, r.points_awarded || 0]));
}
