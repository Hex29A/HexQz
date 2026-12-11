// Scoring modes (mirrors server/scoring.js): labels and the one-line rule
// shown on the lobby and the big screen.
export const SCORING_MODES = [
  { id: 'classic', label: 'Classic', desc: '1 point per correct answer; ties go to the fastest total time' },
  { id: 'bonus', label: 'Bonus', desc: '3 points per correct answer, +1 for the fastest' },
  { id: 'kahoot', label: 'Kahoot', desc: '500–1000 points per correct answer, faster is more' }
];

export function scoringRule(mode, timed) {
  if (mode === 'bonus') return timed ? 'Correct answer = 3 points. The fastest correct answer gets +1.' : 'Correct answer = 3 points.';
  if (mode === 'kahoot') return timed ? 'Correct answer = 500 points, up to 1000 for a fast one.' : 'Correct answer = 500 points.';
  if (mode === 'classic') return timed ? 'Correct answer = 1 point. A tie is decided by the fastest total time.' : 'Correct answer = 1 point.';
  return null;
}

// Points text for the player: "+933", "+1.5" or "0".
export function formatPoints(n) {
  if (!n) return '0';
  return `+${Math.round(n * 100) / 100}`;
}
