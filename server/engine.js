// Session engine: the single phase machine for a running quiz session
// (issues #24, #25, #21).
//
// Phases:  waiting -> get_ready -> question -> correct_answer -> round_result
//          -> scoreboard -> waiting_for_continue -> get_ready ... -> finished
//
// Every transition lives here, is driven by one tracked timer per session,
// re-checks the phase in the database before acting, and emits the same
// socket events the clients already understand. buildSessionState() is the
// one projection of a session used by REST /current and every socket
// handshake, so a reloaded page always gets the full picture.

import db from './db/db.js';
import { sessionMode, applyFastestBonus, questionPoints, addScore, denseRanks, ESTIMATION_TABLES } from './scoring.js';

export const GET_READY_MS = 5000;
export const REVEAL_MS = 5000;
export const ROUND_RESULT_MS = 4000;
export const TIMING_LIMITS = { min: 2, max: 30 };
export const AUTO_ADVANCE_DEFAULT_S = 3;
export const AUTO_ADVANCE_LIMITS = { min: 1, max: 30 };

// Per-quiz pacing with the defaults above as fallback.
export function phaseTimes(quizId) {
  const q = db.prepare('SELECT get_ready_seconds, reveal_seconds, winner_seconds FROM quiz WHERE id = ?').get(quizId) || {};
  const ms = (v, fallback) => (Number.isInteger(v) && v >= TIMING_LIMITS.min && v <= TIMING_LIMITS.max ? v * 1000 : fallback);
  return {
    getReady: ms(q.get_ready_seconds, GET_READY_MS),
    reveal: ms(q.reveal_seconds, REVEAL_MS),
    winner: ms(q.winner_seconds, ROUND_RESULT_MS)
  };
}
export const REVEAL_PHASES = ['correct_answer', 'round_result', 'scoreboard', 'waiting_for_continue'];

let io = null;
export function attachIo(instance) { io = instance; }
function emit(sessionId, event, payload) {
  if (io) io.to(`session:${sessionId}`).emit(event, payload);
}

// ---------- timers ----------
const timers = new Map(); // sessionId -> Set<timeoutId>
const closedQuestions = new Map(); // sessionId -> Set<questionId>

function schedule(sessionId, fn, delay) {
  const id = setTimeout(() => {
    timers.get(sessionId)?.delete(id);
    try { fn(); } catch (e) { console.error(`[ENGINE] timer for ${sessionId} failed:`, e); }
  }, delay);
  if (!timers.has(sessionId)) timers.set(sessionId, new Set());
  timers.get(sessionId).add(id);
  return id;
}

export function clearTimers(sessionId) {
  const set = timers.get(sessionId);
  if (!set) return;
  for (const id of set) clearTimeout(id);
  timers.delete(sessionId);
}

export function cleanupSession(sessionId) {
  clearTimers(sessionId);
  closedQuestions.delete(sessionId);
}

// ---------- queries ----------
export function loadSession(sessionId) {
  return db.prepare('SELECT * FROM session WHERE id = ?').get(sessionId) || null;
}

export function getQuestions(quizId) {
  return db.prepare('SELECT * FROM question WHERE quiz_id = ? ORDER BY sort_order').all(quizId);
}

export function publicQuestion(q, { revealed = false } = {}) {
  if (!q) return null;
  return {
    id: q.id,
    text: q.text,
    imageUrl: q.image_url,
    type: q.type,
    correctValue: revealed ? q.correct_value : null
  };
}

export function publicAnswers(questionId) {
  return db.prepare('SELECT id, text, part_label FROM answer WHERE question_id = ?').all(questionId)
    .map(a => ({ id: a.id, text: a.text, partLabel: a.part_label || undefined }));
}

// The question players can still answer, or null. Its points must not show up
// in any standings until it closes: they would tell whether an answer is right.
function openQuestionId(session) {
  if (session?.status !== 'active' || session.current_phase !== 'question') return null;
  return getQuestions(session.quiz_id)[session.current_question_index]?.id || null;
}

export function getSessionScores(sessionId) {
  const session = loadSession(sessionId);
  const open = openQuestionId(session);
  // Same ordering as standingsOrder(), but without the open question.
  const tieBreak = sessionMode(session) === 'classic' ? ', total_ms ASC' : '';
  return db.prepare(`
    SELECT p.display_name, p.team_name,
      ROUND(p.score - COALESCE((SELECT r.points_awarded FROM response r
        WHERE r.participant_id = p.id AND r.question_id = ?), 0), 2) AS score,
      (SELECT COALESCE(SUM(r.response_time_ms), 0) FROM response r
        WHERE r.participant_id = p.id AND r.is_correct = 1 AND r.question_id IS NOT ?) AS total_ms
    FROM participant p
    WHERE p.session_id = ?
    ORDER BY score DESC${tieBreak}
  `).all(open, open, sessionId).map(p => ({ name: p.display_name, team: p.team_name, score: p.score }));
}

function modeForSession(sessionId) {
  return sessionMode(loadSession(sessionId));
}

export function getRoundWinner(questionId, sessionId) {
  const w = db.prepare(`
    SELECT p.id as participant_id, p.display_name, p.team_name, r.points_awarded, r.response_time_ms
    FROM response r
    JOIN participant p ON p.id = r.participant_id
    WHERE r.question_id = ? AND p.session_id = ?
      AND r.is_correct = 1 AND r.points_awarded > 0
      AND r.response_time_ms IS NOT NULL AND r.response_time_ms > 0
    ORDER BY r.response_time_ms ASC
    LIMIT 1
  `).get(questionId, sessionId);
  if (!w) return null;
  return { participantId: w.participant_id, name: w.display_name, team: w.team_name, points: w.points_awarded, timeMs: w.response_time_ms };
}

export function getAnswerCount(questionId, sessionId) {
  const answered = db.prepare(`
    SELECT p.display_name FROM response r
    JOIN participant p ON p.id = r.participant_id
    WHERE r.question_id = ? AND p.session_id = ?
  `).all(questionId, sessionId).map(r => r.display_name);
  const all = db.prepare('SELECT display_name FROM participant WHERE session_id = ?').all(sessionId).map(p => p.display_name);
  return { count: answered.length, total: all.length, answered, waiting: all.filter(n => !answered.includes(n)) };
}

export function questionStats(question, sessionId) {
  const counts = db.prepare(`
    SELECT COUNT(*) as total, SUM(r.is_correct) as correct FROM response r
    JOIN participant p ON p.id = r.participant_id
    WHERE r.question_id = ? AND p.session_id = ?
  `).get(question.id, sessionId);
  const correctAnswers = db.prepare('SELECT id, text, part_label FROM answer WHERE question_id = ? AND is_correct = 1').all(question.id)
    .map(a => ({ id: a.id, text: a.text, partLabel: a.part_label || undefined }));
  return {
    question: { id: question.id, text: question.text, type: question.type, correctValue: question.correct_value },
    correctAnswers,
    correctCount: counts?.correct || 0,
    totalCount: counts?.total || 0
  };
}

// Full projection of a session for clients (issue #25).
export function buildSessionState(sessionId) {
  const session = loadSession(sessionId);
  if (!session) return null;
  const quiz = db.prepare('SELECT theme_color, light_mode, hide_scores_until_end, show_scoreboard, cover_image_url, cover_text FROM quiz WHERE id = ?').get(session.quiz_id);
  const questions = getQuestions(session.quiz_id);
  // Hidden standings stay hidden in the polled state too, not just in the UI.
  const hidden = !!quiz?.hide_scores_until_end && session.status === 'active';
  // Scoreboard off: the per-question splash still runs, but the running
  // standings are never sent mid-game, so nobody can see who leads.
  const noScoreboard = quiz?.show_scoreboard === 0 && session.status === 'active';
  const base = {
    status: session.status,
    joinCode: session.join_code,
    sessionName: session.session_name,
    totalQuestions: questions.length,
    scores: hidden || noScoreboard ? [] : getSessionScores(sessionId),
    scoresHidden: hidden,
    scoreboardHidden: noScoreboard,
    themeColor: quiz?.theme_color || null,
    lightMode: !!quiz?.light_mode,
    answerTimeSeconds: session.answer_time_seconds || null,
    scoringMode: sessionMode(session),
    scoreboardPauseSeconds: session.scoreboard_pause_seconds || 10,
    getReadySeconds: phaseTimes(session.quiz_id).getReady / 1000,
    autoAdvance: !!session.auto_mode,
    autoAdvanceSeconds: autoAdvanceSeconds(session)
  };

  if (session.status === 'waiting') {
    const participants = db.prepare('SELECT display_name, team_name FROM participant WHERE session_id = ?').all(sessionId);
    return { ...base, questionIndex: 0, coverImageUrl: quiz?.cover_image_url || null, coverText: quiz?.cover_text || null, participants: participants.map(p => ({ displayName: p.display_name, teamName: p.team_name })) };
  }

  if (session.status === 'finished') {
    return {
      ...base,
      questionIndex: questions.length,
      questions: questions.map(q => ({ id: q.id, text: q.text, type: q.type, sortOrder: q.sort_order }))
    };
  }

  const phase = session.current_phase;
  const index = session.current_question_index;
  const current = questions[index] || null;
  const revealed = REVEAL_PHASES.includes(phase) && !hidden;
  const state = {
    ...base,
    currentPhase: phase,
    questionIndex: index,
    question: null,
    answers: [],
    questionStartedAt: phase === 'question' ? session.question_started_at : null,
    getReadyStartedAt: phase === 'get_ready' ? session.question_started_at : null,
    // Lets phones fetch the next image during the countdown, so a slow
    // download does not eat into their (speed-scored) answer time.
    preloadImageUrl: phase === 'get_ready' ? current?.image_url || null : null,
    answerCount: null,
    roundWinner: null,
    questionStats: null,
    nextQuestion: null
  };
  // During get_ready the upcoming question is not shown yet.
  if (current && phase !== 'get_ready') {
    state.question = publicQuestion(current, { revealed });
    state.answers = publicAnswers(current.id);
    state.answerCount = getAnswerCount(current.id, sessionId);
  }
  if (current && revealed) {
    state.roundWinner = getRoundWinner(current.id, sessionId);
    state.questionStats = questionStats(current, sessionId);
    state.questionPoints = questionPoints(current.id, sessionId);
  }
  if (current && (revealed || phase === 'waiting_for_continue')) {
    const next = questions[index + 1];
    state.nextQuestion = next ? publicQuestion(next) : null;
  }
  return state;
}

// ---------- transitions ----------
function setPhase(sessionId, phase, extra = {}) {
  const cols = ['current_phase = ?'];
  const vals = [phase];
  for (const [k, v] of Object.entries(extra)) { cols.push(`${k} = ?`); vals.push(v); }
  vals.push(sessionId);
  db.prepare(`UPDATE session SET ${cols.join(', ')} WHERE id = ?`).run(...vals);
}

function activeSession(sessionId, expectedPhases) {
  const s = loadSession(sessionId);
  if (!s || s.status !== 'active') return null;
  if (expectedPhases && !expectedPhases.includes(s.current_phase)) return null;
  return s;
}

export function generateJoinCode() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    if (!db.prepare('SELECT id FROM session WHERE join_code = ?').get(code)) return code;
  }
  throw new Error('Could not generate unique join code');
}

// Start: waiting -> get_ready for question 0. Returns an error string or null.
export function startSession(sessionId) {
  const session = loadSession(sessionId);
  if (!session) return 'Session not found';
  if (session.status === 'finished') return 'Session already finished';
  if (session.status === 'active' && !(session.current_phase === 'get_ready' && session.current_question_index === 0)) {
    return 'Session already started';
  }
  const questions = getQuestions(session.quiz_id);
  if (questions.length === 0) return 'Quiz has no questions';
  cleanupSession(sessionId);
  // Freeze the scoring mode: editing the quiz mid-game must not mix two scales.
  db.prepare('UPDATE session SET status = ?, scoring_mode = ? WHERE id = ?').run('active', sessionMode({ ...session, scoring_mode: null }), sessionId);
  beginQuestion(sessionId, 0);
  return null;
}

// get_ready countdown, then the question. Finishes the session when past the end.
export function beginQuestion(sessionId, index) {
  const session = activeSession(sessionId);
  if (!session) return;
  const questions = getQuestions(session.quiz_id);
  if (index >= questions.length) return finishSession(sessionId);

  clearTimers(sessionId);
  const { getReady } = phaseTimes(session.quiz_id);
  const startedAt = Math.floor(Date.now() / 1000);
  setPhase(sessionId, 'get_ready', { current_question_index: index, question_started_at: startedAt });
  emit(sessionId, 'session:get_ready', {
    countdown: getReady / 1000,
    getReadyStartedAt: startedAt,
    nextQuestionIndex: index,
    totalQuestions: questions.length,
    preloadImageUrl: questions[index].image_url || null
  });
  schedule(sessionId, () => showQuestion(sessionId, index), getReady);
}

export function showQuestion(sessionId, index) {
  const session = activeSession(sessionId);
  if (!session) return;
  const questions = getQuestions(session.quiz_id);
  const question = questions[index];
  if (!question) return finishSession(sessionId);

  const startedAt = Math.floor(Date.now() / 1000);
  setPhase(sessionId, 'question', { current_question_index: index, question_started_at: startedAt });
  emit(sessionId, 'session:question', {
    question: publicQuestion(question),
    answers: publicAnswers(question.id),
    questionIndex: index,
    totalQuestions: questions.length,
    questionStartedAt: startedAt,
    answerTimeSeconds: session.answer_time_seconds || null
  });
  if (session.answer_time_seconds) {
    schedule(sessionId, () => closeQuestion(sessionId), session.answer_time_seconds * 1000);
  }
}

// Close the open question: score, reveal, then the automatic result sequence.
// Safe to call from the timer, from "everyone answered" and from the host.
export function closeQuestion(sessionId) {
  const session = activeSession(sessionId, ['question']);
  if (!session) return false;
  const questions = getQuestions(session.quiz_id);
  const question = questions[session.current_question_index];
  if (!question) return false;
  if (!closedQuestions.has(sessionId)) closedQuestions.set(sessionId, new Set());
  if (closedQuestions.get(sessionId).has(question.id)) return false;
  closedQuestions.get(sessionId).add(question.id);
  clearTimers(sessionId);

  if (question.type === 'estimation' && question.correct_value !== null) {
    scoreEstimationQuestion(question, sessionId);
  }
  applyFastestBonus(question, sessionId);
  // Hidden mode: no reveal at all — lock the answers and wait for the host.
  if (scoresHidden(session)) {
    console.log(`[CLOSE] ${sessionId} Q${session.current_question_index + 1}: answers locked (hidden mode)`);
    nextAfterResults(sessionId, session);
    return true;
  }
  const stats = questionStats(question, sessionId);
  const winner = getRoundWinner(question.id, sessionId);
  console.log(`[CLOSE] ${sessionId} Q${session.current_question_index + 1}: winner=${winner ? `${winner.name} ${winner.timeMs}ms` : 'none'}`);

  const { reveal } = phaseTimes(session.quiz_id);
  setPhase(sessionId, 'correct_answer');
  emit(sessionId, 'session:correct_answer', { ...stats, questionPoints: questionPoints(question.id, sessionId), displayDuration: reveal / 1000 });
  schedule(sessionId, () => showRoundResult(sessionId), reveal);
  return true;
}

export function showRoundResult(sessionId) {
  const session = activeSession(sessionId, ['correct_answer']);
  if (!session) return;
  clearTimers(sessionId);
  // Hidden mode (e.g. a session resumed in this phase): skip winner and scoreboard.
  if (scoresHidden(session)) return nextAfterResults(sessionId, session);
  const question = getQuestions(session.quiz_id)[session.current_question_index];
  const winner = question ? getRoundWinner(question.id, sessionId) : null;
  if (!winner) return afterRoundResult(sessionId);
  const { winner: winnerMs } = phaseTimes(session.quiz_id);
  setPhase(sessionId, 'round_result');
  emit(sessionId, 'session:round_result', { winner, displayDuration: winnerMs / 1000 });
  schedule(sessionId, () => afterRoundResult(sessionId), winnerMs);
}

// Scoreboard off: go straight on to the next question instead of showing standings.
export function afterRoundResult(sessionId) {
  const session = activeSession(sessionId, ['correct_answer', 'round_result']);
  if (!session) return;
  if (!scoreboardShown(session)) {
    clearTimers(sessionId);
    return nextAfterResults(sessionId, session);
  }
  showScoreboard(sessionId);
}

export function showScoreboard(sessionId) {
  const session = activeSession(sessionId, ['correct_answer', 'round_result']);
  if (!session) return;
  clearTimers(sessionId);
  const question = getQuestions(session.quiz_id)[session.current_question_index];
  const pause = (session.scoreboard_pause_seconds || 10) * 1000;
  setPhase(sessionId, 'scoreboard');
  emit(sessionId, 'session:scores', {
    scores: getSessionScores(sessionId),
    roundWinner: question ? getRoundWinner(question.id, sessionId) : null,
    questionPoints: question ? questionPoints(question.id, sessionId) : {},
    scoreboardPauseSeconds: pause / 1000,
    scoreboardStartedAt: Math.floor(Date.now() / 1000)
  });
  schedule(sessionId, () => afterScoreboard(sessionId), pause);
}

export function afterScoreboard(sessionId) {
  const session = activeSession(sessionId, ['scoreboard']);
  if (!session) return;
  clearTimers(sessionId);
  nextAfterResults(sessionId, session);
}

function scoresHidden(session) {
  const quiz = db.prepare('SELECT hide_scores_until_end FROM quiz WHERE id = ?').get(session.quiz_id);
  return !!quiz?.hide_scores_until_end;
}

function scoreboardShown(session) {
  const quiz = db.prepare('SELECT show_scoreboard FROM quiz WHERE id = ?').get(session.quiz_id);
  return quiz?.show_scoreboard !== 0;
}

export function clampAutoAdvanceSeconds(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return AUTO_ADVANCE_DEFAULT_S;
  return Math.max(AUTO_ADVANCE_LIMITS.min, Math.min(AUTO_ADVANCE_LIMITS.max, n));
}

function autoAdvanceSeconds(session) {
  return clampAutoAdvanceSeconds(session.auto_advance_seconds ?? AUTO_ADVANCE_DEFAULT_S);
}

// Auto-advance: from waiting_for_continue, move on by itself after the pause.
// The timer re-checks the phase and the flag, so a host Continue or turning
// the option off in the meantime wins.
function scheduleAutoAdvance(sessionId, session) {
  if (!session.auto_mode) return;
  const index = session.current_question_index;
  schedule(sessionId, () => {
    const s = activeSession(sessionId, ['waiting_for_continue']);
    if (!s || !s.auto_mode || s.current_question_index !== index) return;
    beginQuestion(sessionId, index + 1);
  }, autoAdvanceSeconds(session) * 1000);
}

// Host: turn auto-advance on or off for a session (any time before it ends).
export function setAutoAdvance(sessionId, enabled, seconds) {
  const session = loadSession(sessionId);
  if (!session) return 'Session not found';
  if (session.status === 'finished') return 'Session already finished';
  const secs = seconds === undefined ? autoAdvanceSeconds(session) : clampAutoAdvanceSeconds(seconds);
  db.prepare('UPDATE session SET auto_mode = ?, auto_advance_seconds = ? WHERE id = ?').run(enabled ? 1 : 0, secs, sessionId);
  if (session.status === 'active' && session.current_phase === 'waiting_for_continue') {
    clearTimers(sessionId);
    scheduleAutoAdvance(sessionId, loadSession(sessionId));
  }
  emit(sessionId, 'session:auto_advance', { autoAdvance: !!enabled, autoAdvanceSeconds: secs });
  return null;
}

function nextAfterResults(sessionId, session) {
  const questions = getQuestions(session.quiz_id);
  const index = session.current_question_index;
  if (index + 1 >= questions.length) return finishSession(sessionId);
  const question = questions[index];
  const hidden = scoresHidden(session);
  setPhase(sessionId, 'waiting_for_continue');
  emit(sessionId, 'session:waiting_for_continue', {
    nextIndex: index + 1,
    nextQuestion: publicQuestion(questions[index + 1]),
    ...(hidden
      ? { scoresHidden: true, answerCount: getAnswerCount(question.id, sessionId) }
      : { questionStats: questionStats(question, sessionId), ...(scoreboardShown(session) ? {} : { scoreboardHidden: true }) }),
    ...(session.auto_mode ? { autoAdvanceSeconds: autoAdvanceSeconds(session) } : {})
  });
  scheduleAutoAdvance(sessionId, session);
}

// Host: next question (from any post-question phase). Returns message or null.
export function continueSession(sessionId) {
  const session = loadSession(sessionId);
  if (!session || session.status !== 'active') return 'Session not active';
  if (session.current_phase === 'get_ready') return 'Already advancing';
  if (session.current_phase === 'question') return 'Already on a question';
  beginQuestion(sessionId, session.current_question_index + 1);
  return null;
}

// Host: skip the current result phase.
export function advancePhase(sessionId) {
  const session = loadSession(sessionId);
  if (!session || session.status !== 'active') return 'Session not active';
  switch (session.current_phase) {
    case 'question': closeQuestion(sessionId); break;
    case 'correct_answer': showRoundResult(sessionId); break;
    case 'round_result': afterRoundResult(sessionId); break;
    case 'scoreboard': afterScoreboard(sessionId); break;
    case 'waiting_for_continue': beginQuestion(sessionId, session.current_question_index + 1); break;
    default: return 'Nothing to advance';
  }
  return null;
}

export function finishSession(sessionId) {
  const session = loadSession(sessionId);
  if (!session) return;
  clearTimers(sessionId);
  const total = getQuestions(session.quiz_id).length;
  db.prepare('UPDATE session SET status = ?, current_phase = ?, current_question_index = ? WHERE id = ?')
    .run('finished', 'finished', total, sessionId);
  emit(sessionId, 'session:finished', { results: getSessionScores(sessionId), resultsUrl: `/results/${sessionId}` });
  cleanupSession(sessionId);
}

// Host: wipe participants and responses, new join code, back to waiting.
export function resetSession(sessionId) {
  cleanupSession(sessionId);
  emit(sessionId, 'session:reset');
  const joinCode = generateJoinCode();
  db.transaction(() => {
    db.prepare('DELETE FROM participant WHERE session_id = ?').run(sessionId); // responses cascade
    db.prepare(`
      UPDATE session SET status = 'waiting', current_question_index = 0,
        question_started_at = NULL, current_phase = 'waiting', scoring_mode = NULL, join_code = ?
      WHERE id = ?
    `).run(joinCode, sessionId);
  })();
  return joinCode;
}

// Score an estimation question for ONE session: place the answers by
// distance (dense ranking, equal distance = same place) and pay the mode's
// table: classic 1, bonus 3/2/1, kahoot 1000/600/300; the rest score 0.
// Transactional and idempotent per session.
const scoreEstimationQuestion = db.transaction((question, sessionId) => {
  const responses = db.prepare(`
    SELECT r.id, r.participant_id, r.text_answer, r.points_awarded FROM response r
    JOIN participant p ON p.id = r.participant_id
    WHERE r.question_id = ? AND p.session_id = ? AND r.text_answer IS NOT NULL
  `).all(question.id, sessionId);
  if (responses.length === 0 || responses.some(r => r.points_awarded > 0)) return;

  const ranked = responses
    .map(r => ({ ...r, distance: Math.abs(parseFloat(r.text_answer) - question.correct_value) }))
    .filter(r => !Number.isNaN(r.distance));
  const places = denseRanks(ranked.map(r => r.distance));
  const table = ESTIMATION_TABLES[modeForSession(sessionId)];

  const updateResponse = db.prepare('UPDATE response SET is_correct = ?, points_awarded = ? WHERE id = ?');
  ranked.forEach((r, i) => {
    const points = table[places[i]] ?? 0;
    updateResponse.run(points > 0 ? 1 : 0, points, r.id);
    addScore(r.participant_id, points);
  });
});

// Called once at boot (issue #21): sessions that were mid-flight when the
// process died pick up where they were instead of freezing.
export function resumeActiveSessions() {
  const active = db.prepare("SELECT * FROM session WHERE status = 'active'").all();
  for (const s of active) {
    const now = Math.floor(Date.now() / 1000);
    switch (s.current_phase) {
      case 'get_ready':
        showQuestion(s.id, s.current_question_index);
        break;
      case 'question':
        if (s.answer_time_seconds) {
          const remaining = (s.question_started_at || now) + s.answer_time_seconds - now;
          if (remaining <= 0) closeQuestion(s.id);
          else schedule(s.id, () => closeQuestion(s.id), remaining * 1000);
        }
        break;
      case 'correct_answer':
        showRoundResult(s.id);
        break;
      case 'round_result':
        afterRoundResult(s.id);
        break;
      case 'scoreboard':
        afterScoreboard(s.id);
        break;
      case 'waiting_for_continue':
        scheduleAutoAdvance(s.id, s); // no-op unless auto-advance is on: then the host decides
        break;
      default:
        break;
    }
    console.log(`[RESUME] session ${s.id} resumed in phase ${s.current_phase}`);
  }
  return active.length;
}

