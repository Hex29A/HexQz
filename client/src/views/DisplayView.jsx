import { useState, useEffect, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';
import useSessionSocket, { socket } from '../hooks/useSessionSocket.js';
import { useCountdown, useGetReadyCountdown } from '../hooks/useCountdown.js';
import { viewPhase } from '../lib/phase.js';
import { preloadImage } from '../lib/preload.js';
import { scoringRule } from '../lib/scoring.js';
import Scoreboard from '../components/Scoreboard.jsx';

function MiniQR({ joinCode }) {
  if (!joinCode) return null;
  const joinUrl = typeof window !== 'undefined' ? `${window.location.origin}/join` : '';
  const qrUrl = `${joinUrl}?code=${joinCode}`;
  return (
    <div className="fixed bottom-4 left-4 z-50 flex items-center gap-2 bg-black/60 backdrop-blur-sm rounded-xl p-2 border border-white/10">
      <QRCodeSVG value={qrUrl} size={64} bgColor="transparent" fgColor="white" />
      <div className="flex flex-col pr-2">
        <span className="text-[10px] text-white/50 leading-tight">Join at</span>
        <span className="text-xs font-mono font-bold text-white/80 leading-tight">{window.location.host}/join</span>
        <span className="text-lg font-bold text-accent leading-tight">{joinCode}</span>
      </div>
    </div>
  );
}

// Who has answered so far: names only (never what they answered or their
// score), so it is safe in hidden-scores mode too.
function AnsweredNames({ names }) {
  if (!names?.length) return null;
  return (
    <div className="flex flex-wrap justify-center gap-2 max-w-4xl mx-auto mt-6" aria-label="Answered">
      {names.map(n => (
        <span key={n} className="px-3 py-1 rounded-full bg-green-500/20 border border-green-500/60 text-green-300 text-lg font-semibold">{n}</span>
      ))}
    </div>
  );
}

// Display mode for showing on a screen/projector during quiz. Read-only:
// it needs no admin token (issue #5) and hydrates from session:state.
export default function DisplayView() {
  const { sessionId } = useParams();

  const [phase, setPhase] = useState('waiting');
  const [question, setQuestion] = useState(null);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [totalQuestions, setTotalQuestions] = useState(0);
  const [scores, setScores] = useState([]);
  const [joinCode, setJoinCode] = useState('');
  const [answerTimeSeconds, setAnswerTimeSeconds] = useState(null);
  const [questionStartedAt, setQuestionStartedAt] = useState(null);
  const [getReadyStartedAt, setGetReadyStartedAt] = useState(null);
  const [getReadySeconds, setGetReadySeconds] = useState(5);
  const [answerCount, setAnswerCount] = useState({ count: 0, total: 0, answered: [] });
  const [winner, setWinner] = useState(null);
  const [roundWinner, setRoundWinner] = useState(null);
  const [questionWinner, setQuestionWinner] = useState(null);
  const [sessionName, setSessionName] = useState('');
  const [correctAnswers, setCorrectAnswers] = useState([]);
  const [correctAnswerQuestion, setCorrectAnswerQuestion] = useState(null);
  const [answers, setAnswers] = useState([]);
  const [scoreboardHidden, setScoreboardHidden] = useState(false);
  const [cover, setCover] = useState({ imageUrl: null, text: null });
  const [rule, setRule] = useState(null);

  const timeRemaining = useCountdown(questionStartedAt, answerTimeSeconds, phase === 'question');
  const getReadyCountdown = useGetReadyCountdown(getReadyStartedAt, getReadySeconds, phase === 'getReady');

  const applyState = useCallback((data) => {
    if (!data || data.error) return;
    setJoinCode(data.joinCode || '');
    setScores(data.scores || []);
    setSessionName(data.sessionName || '');
    setTotalQuestions(data.totalQuestions || 0);
    setScoreboardHidden(!!data.scoreboardHidden);
    setRule(scoringRule(data.scoringMode, !!data.answerTimeSeconds));
    if (data.status === 'waiting') setCover({ imageUrl: data.coverImageUrl || null, text: data.coverText || null });
    if (data.answerTimeSeconds !== undefined) setAnswerTimeSeconds(data.answerTimeSeconds);
    if (data.getReadySeconds) setGetReadySeconds(data.getReadySeconds);
    preloadImage(data.preloadImageUrl);
    const view = viewPhase(data);
    if (view === 'finished' && data.scores?.length) setWinner(data.scores[0]);
    if (data.status === 'active') {
      setQuestionIndex(data.questionIndex);
      setQuestion(data.question);
      setAnswers(data.answers || []);
      setQuestionStartedAt(data.questionStartedAt || null);
      setGetReadyStartedAt(data.getReadyStartedAt || null);
      if (data.answerCount) setAnswerCount({ count: data.answerCount.count, total: data.answerCount.total, answered: data.answerCount.answered || [] });
      setRoundWinner(data.roundWinner || null);
      setQuestionWinner(data.roundWinner || null);
      if (data.questionStats) {
        setCorrectAnswerQuestion(data.questionStats.question);
        setCorrectAnswers(data.questionStats.correctAnswers || []);
      }
    }
    setPhase(view);
  }, []);

  useSessionSocket({
    deps: [sessionId],
    join: () => socket.emit('rejoin:session', { sessionId }),
    handlers: {
      'session:state': applyState,
      'session:get_ready': (d) => { preloadImage(d.preloadImageUrl); if (d.countdown) setGetReadySeconds(d.countdown); setGetReadyStartedAt(d.getReadyStartedAt); setQuestionIndex(d.nextQuestionIndex); setTotalQuestions(d.totalQuestions); setPhase('getReady'); },
      'session:question': (d) => {
        setQuestion(d.question); setQuestionIndex(d.questionIndex); setTotalQuestions(d.totalQuestions);
        setAnswers(d.answers || []); setAnswerCount({ count: 0, total: 0, answered: [] }); setRoundWinner(null); setQuestionWinner(null);
        setQuestionStartedAt(d.questionStartedAt || null);
        if (d.answerTimeSeconds !== undefined) setAnswerTimeSeconds(d.answerTimeSeconds);
        setPhase('question');
      },
      'session:answer_count': (d) => setAnswerCount({ count: d.count, total: d.total, answered: d.answered || [] }),
      'session:correct_answer': (d) => { setCorrectAnswerQuestion(d.question); setCorrectAnswers(d.correctAnswers || []); setPhase('correctAnswer'); },
      'session:round_result': (d) => { setRoundWinner(d.winner); setQuestionWinner(d.winner || null); setPhase('roundResult'); },
      'session:scores': (d) => { setScores(d.scores || []); setQuestionWinner(d.roundWinner || null); setPhase('scoreboard'); },
      'session:waiting_for_continue': (d) => {
        if (d?.answerCount) setAnswerCount({ count: d.answerCount.count, total: d.answerCount.total, answered: d.answerCount.answered || [] });
        if (d?.scoreboardHidden) setScoreboardHidden(true);
        setPhase(d?.scoresHidden ? 'locked' : 'scoreboard');
      },
      'session:finished': (d) => { setPhase('finished'); setScores(d.results || []); if (d.results?.length) setWinner(d.results[0]); },
      'session:reset': () => { setPhase('waiting'); setScores([]); setQuestion(null); setQuestionIndex(0); setAnswerCount({ count: 0, total: 0, answered: [] }); }
    }
  });

  useEffect(() => {
    fetch(`/api/session/${sessionId}/current`).then(r => r.json()).then(applyState).catch(() => {});
  }, [sessionId, applyState]);

  const timerPercentage = timeRemaining !== null && answerTimeSeconds > 0 
    ? (timeRemaining / answerTimeSeconds) * 100 
    : 100;
  
  const timerColor = timerPercentage > 50 ? 'bg-green-500' : timerPercentage > 20 ? 'bg-yellow-500' : 'bg-red-500';

  // Waiting phase
  if (phase === 'waiting') {
    const joinUrl = typeof window !== 'undefined' ? `${window.location.origin}/join` : '';
    const qrUrl = joinCode ? `${joinUrl}?code=${joinCode}` : joinUrl;

    // Cover set: the image gets most of the screen, uncropped and with nothing
    // drawn over it; the join details sit in their own column beside it
    // (stacked below on a portrait screen).
    if (cover.imageUrl || cover.text) {
      return (
        <div className="flex flex-col landscape:flex-row min-h-screen bg-gradient-to-br from-bg via-bg-secondary to-bg">
          <a
            href={`/host/${sessionId}`}
            className="absolute top-4 right-4 z-10 px-4 py-2 bg-gray-800 hover:bg-gray-700 rounded-lg text-sm font-semibold transition border border-gray-700"
          >
            🎮 Host Controls
          </a>
          <div className="flex-1 landscape:basis-2/3 flex flex-col items-center justify-center p-8 min-h-0">
            {cover.text && <h1 className="text-6xl font-bold text-center mb-6 text-accent">{cover.text}</h1>}
            {cover.imageUrl && (
              <img src={cover.imageUrl} alt="" className="max-w-full max-h-[80vh] landscape:max-h-[85vh] object-contain rounded-2xl shadow-2xl" />
            )}
          </div>
          <div className="landscape:basis-1/3 flex flex-col items-center justify-center p-8 gap-4 bg-black/20 border-t landscape:border-t-0 landscape:border-l border-white/10">
            {sessionName && <h2 className="text-4xl font-bold text-accent text-center">{sessionName}</h2>}
            {joinCode && (
              <QRCodeSVG value={qrUrl} size={240} bgColor="transparent" fgColor="currentColor" className="text-white" />
            )}
            <div className="text-7xl font-bold tracking-wider text-accent">{joinCode}</div>
            <p className="text-2xl font-mono font-semibold text-white">{window.location.host}/join</p>
            <p className="text-lg text-text-secondary text-center">Scan QR code or enter code to join</p>
            {rule && <p className="text-xl text-white/80 text-center mt-2">{rule}</p>}
          </div>
        </div>
      );
    }

    return (
      <div className="flex flex-col items-center justify-center min-h-screen p-8 bg-gradient-to-br from-bg via-bg-secondary to-bg">
        <a 
          href={`/host/${sessionId}`}
          className="absolute top-4 right-4 px-4 py-2 bg-gray-800 hover:bg-gray-700 rounded-lg text-sm font-semibold transition border border-gray-700"
        >
          🎮 Host Controls
        </a>
        
        {sessionName && (
          <div className="mb-8">
            <h2 className="text-6xl font-bold text-accent text-center animate-pulse">{sessionName}</h2>
          </div>
        )}
        
        <h1 className="text-6xl font-bold mb-8 text-center">Ready to Start!</h1>
        
        {/* QR Code */}
        {joinCode && (
          <div className="mb-6">
            <QRCodeSVG 
              value={qrUrl} 
              size={280} 
              bgColor="transparent" 
              fgColor="currentColor"
              className="text-white"
            />
          </div>
        )}
        
        {/* Join Code */}
        <div className="text-9xl font-bold mb-4 tracking-wider text-accent">{joinCode}</div>
        
        {/* Join URL */}
        <p className="text-4xl font-mono font-semibold mb-4 text-white">{window.location.host}/join</p>
        
        <p className="text-2xl text-text-secondary">Scan QR code or enter code to join</p>
        {rule && <p className="text-3xl text-white/80 text-center mt-6">{rule}</p>}
      </div>
    );
  }

  // Question phase
  if (phase === 'question' && question) {
    return (
      <div className="flex flex-col min-h-screen p-8 bg-gradient-to-br from-bg via-bg-secondary to-bg">
        <MiniQR joinCode={joinCode} />
        <a 
          href={`/host/${sessionId}`}
          className="absolute top-4 right-4 px-3 py-1.5 bg-gray-800/80 hover:bg-gray-700 rounded-lg text-xs font-semibold transition border border-gray-700 opacity-50 hover:opacity-100"
        >
          🎮 Host
        </a>
        {/* Top Bar with Timer */}
        <div className="flex justify-between items-center mb-6">
          <span className="text-2xl text-text-secondary">Question {questionIndex + 1} of {totalQuestions}</span>
          
          {/* Large Countdown Timer */}
          <div className="flex items-center gap-4">
            <span className="text-xl text-text-secondary">{answerCount.count}/{answerCount.total} answered</span>
            {timeRemaining !== null && (
              <div className="relative flex items-center justify-center">
                <div className={`w-24 h-24 rounded-full border-8 flex items-center justify-center ${
                  timerPercentage > 50 ? 'border-green-500 bg-green-500/10' : 
                  timerPercentage > 20 ? 'border-yellow-500 bg-yellow-500/10' : 
                  'border-red-500 bg-red-500/10 animate-pulse'
                }`}>
                  <span className={`text-4xl font-bold ${
                    timerPercentage > 50 ? 'text-green-400' : 
                    timerPercentage > 20 ? 'text-yellow-400' : 
                    'text-red-400'
                  }`}>
                    {Math.ceil(timeRemaining)}
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Timer Bar */}
        {timeRemaining !== null && (
          <div className="mb-6">
            <div className="w-full h-3 bg-bg-card rounded-full overflow-hidden">
              <div 
                className={`h-full ${timerColor} transition-all duration-300 ease-linear`}
                style={{ width: `${timerPercentage}%` }}
              />
            </div>
          </div>
        )}

        {/* Question */}
        <div className="flex-1 flex flex-col justify-center">
          <h2 className="text-5xl font-bold text-center mb-6">{question.text}</h2>
          {question.imageUrl && (
            <img src={question.imageUrl} alt="" className="max-h-96 mx-auto rounded-lg shadow-2xl mb-6" />
          )}
          {answers.length > 0 && (question.type === 'single_choice' || question.type === 'multiple_choice' || question.type === 'true_false') && (
            <div className="grid grid-cols-2 gap-4 max-w-4xl mx-auto w-full mt-4">
              {answers.map((a, idx) => {
                const colors = ['bg-red-600/30 border-red-500', 'bg-blue-600/30 border-blue-500', 'bg-yellow-600/30 border-yellow-500', 'bg-green-600/30 border-green-500', 'bg-purple-600/30 border-purple-500', 'bg-pink-600/30 border-pink-500'];
                const letters = ['A', 'B', 'C', 'D', 'E', 'F'];
                return (
                  <div key={a.id} className={`${colors[idx % colors.length]} border-2 rounded-xl p-5 flex items-center gap-4`}>
                    <span className="text-2xl font-bold text-white/60 w-10">{letters[idx]}</span>
                    <span className="text-2xl font-semibold text-white">{a.text}</span>
                  </div>
                );
              })}
            </div>
          )}
          <AnsweredNames names={answerCount.answered} />
        </div>
      </div>
    );
  }

  // Correct Answer Reveal Phase
  if (phase === 'correctAnswer' && correctAnswerQuestion) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen p-8 bg-gradient-to-br from-bg via-bg-secondary to-bg">
        <MiniQR joinCode={joinCode} />
        <div className="text-8xl mb-6 animate-pulse">✅</div>
        <h1 className="text-6xl font-bold mb-8 text-center text-green-400">Correct Answer!</h1>
        
        <div className="bg-bg-card/50 backdrop-blur-sm border-2 border-green-500 rounded-2xl p-12 shadow-2xl max-w-4xl w-full">
          <h2 className="text-4xl font-bold mb-8 text-center text-text-secondary">{correctAnswerQuestion.text}</h2>
          
          {correctAnswerQuestion.type === 'numeric' && (
            <div className="text-center">
              <p className="text-6xl font-bold text-green-400">{correctAnswerQuestion.correctValue}</p>
            </div>
          )}
          
          {(correctAnswerQuestion.type === 'single_choice' || correctAnswerQuestion.type === 'true_false' || correctAnswerQuestion.type === 'multiple_choice' || correctAnswerQuestion.type === 'free_text') && (
            <div className="space-y-4">
              {correctAnswers.map((answer, idx) => (
                <div key={answer.id || idx} className="bg-green-500/20 border-2 border-green-500 rounded-xl p-6 text-center">
                  <p className="text-4xl font-bold text-green-400">{answer.text}</p>
                </div>
              ))}
            </div>
          )}
          
          {correctAnswerQuestion.type === 'multi_part' && (
            <div className="space-y-4">
              {correctAnswers.reduce((acc, answer) => {
                const label = answer.partLabel || 'Answer';
                if (!acc[label]) acc[label] = [];
                acc[label].push(answer.text);
                return acc;
              }, {}) && Object.entries(correctAnswers.reduce((acc, answer) => {
                const label = answer.partLabel || 'Answer';
                if (!acc[label]) acc[label] = [];
                acc[label].push(answer.text);
                return acc;
              }, {})).map(([label, texts]) => (
                <div key={label} className="bg-green-500/20 border-2 border-green-500 rounded-xl p-6">
                  <p className="text-2xl font-semibold text-green-400 mb-2">{label}:</p>
                  <p className="text-3xl font-bold text-white">{texts.join(' or ')}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // Round Result Phase - Show fastest player
  if (phase === 'roundResult' && roundWinner) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen p-8 bg-gradient-to-br from-bg via-bg-secondary to-bg">
        <MiniQR joinCode={joinCode} />
        <div className="text-8xl mb-6 animate-bounce">⚡</div>
        <h1 className="text-6xl font-bold mb-4 text-center animate-pulse text-accent">Fastest Answer!</h1>
        <div className="bg-bg-card/50 backdrop-blur-sm border-2 border-accent rounded-2xl p-12 mt-8 shadow-2xl">
          <h2 className="text-5xl font-bold mb-4 text-center">{roundWinner.name}</h2>
          {roundWinner.team && (
            <p className="text-3xl text-text-secondary text-center mb-6">{roundWinner.team}</p>
          )}
          <div className="flex items-center justify-center gap-6 mt-6">
            <div className="text-center">
              <p className="text-2xl text-text-secondary">Time</p>
              <p className="text-5xl font-bold text-accent">{(roundWinner.timeMs / 1000).toFixed(2)}s</p>
            </div>
            <div className="text-6xl text-text-secondary">•</div>
            <div className="text-center">
              <p className="text-2xl text-text-secondary">Points</p>
              <p className="text-5xl font-bold text-green-400">+{roundWinner.points}</p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Scoreboard phase
  if (phase === 'scoreboard') {
    return (
      <div className="flex flex-col min-h-screen p-8 bg-gradient-to-br from-bg via-bg-secondary to-bg justify-center">
        <MiniQR joinCode={joinCode} />
        {/* Question Winner - Top Scorer */}
        {questionWinner && (
          <div className="mb-6 text-center">
            <div className="inline-block bg-accent/20 border-2 border-accent rounded-xl px-8 py-4">
              <p className="text-xl text-text-secondary mb-1">🏆 Question Champion</p>
              <h3 className="text-3xl font-bold text-accent">{questionWinner.name}</h3>
              {questionWinner.team && (
                <p className="text-lg text-text-secondary">{questionWinner.team}</p>
              )}
              <p className="text-2xl font-bold text-green-400 mt-2">+{questionWinner.points} points</p>
            </div>
          </div>
        )}

        {scoreboardHidden ? (
          // Scoreboard turned off for this quiz: standings stay a surprise until the end.
          <h2 className="text-5xl font-bold text-center animate-pulse">
            {questionIndex + 1 >= totalQuestions ? 'Final results coming up...' : 'Next question coming up...'}
          </h2>
        ) : (
          <>
            <h2 className="text-5xl font-bold text-center mb-8 animate-pulse">Scoreboard</h2>
            <div className="max-w-4xl mx-auto w-full">
              <Scoreboard scores={scores} maxVisible={10} displayMode={true} />
            </div>
          </>
        )}
      </div>
    );
  }

  // Hidden mode: answers locked, nothing revealed until the end
  if (phase === 'locked') {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen p-8 bg-gradient-to-br from-bg via-bg-secondary to-bg">
        <MiniQR joinCode={joinCode} />
        <div className="text-8xl mb-6">🔒</div>
        <h1 className="text-6xl font-bold mb-8 text-center">Answers locked</h1>
        {question && (
          <h2 className="text-4xl font-bold mb-8 text-center text-text-secondary max-w-4xl">{question.text}</h2>
        )}
        {answerCount.total > 0 && (
          <p className="text-3xl text-text-secondary">{answerCount.count}/{answerCount.total} answered</p>
        )}
        <AnsweredNames names={answerCount.answered} />
      </div>
    );
  }

  // Get Ready phase - Countdown before next question
  if (phase === 'getReady') {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen p-8 bg-gradient-to-br from-bg via-bg-secondary to-bg">
        <MiniQR joinCode={joinCode} />
        <h1 className="text-7xl font-bold mb-12 text-center animate-pulse">Get Ready!</h1>
        {getReadyCountdown !== null && getReadyCountdown > 0 && (
          <div className="relative">
            <div className="w-48 h-48 rounded-full border-8 border-accent bg-accent/10 flex items-center justify-center animate-pulse">
              <span className="text-9xl font-bold text-accent">{getReadyCountdown}</span>
            </div>
          </div>
        )}
        {getReadyCountdown === 0 && (
          <div className="text-6xl font-bold text-green-400 animate-bounce">GO!</div>
        )}
      </div>
    );
  }

  // Finished phase - Winner announcement
  if (phase === 'finished') {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen p-8 bg-gradient-to-br from-bg via-bg-secondary to-bg">
        <MiniQR joinCode={joinCode} />
        <div className="text-8xl mb-6 animate-bounce">🏆</div>
        <h1 className="text-6xl font-bold mb-4 text-center animate-pulse">Quiz Complete!</h1>
        {winner && (
          <>
            <h2 className="text-4xl font-bold mb-2 text-accent animate-pulse">Winner: {winner.name}</h2>
            <p className="text-3xl text-text-secondary mb-8">Score: {winner.score.toLocaleString()}</p>
          </>
        )}
        <div className="max-w-4xl w-full mt-8">
          <h3 className="text-3xl font-bold mb-4 text-center">Final Standings</h3>
          <Scoreboard scores={scores} maxVisible={10} displayMode={true} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-center min-h-screen">
      <div className="animate-pulse text-2xl">Loading...</div>
    </div>
  );
}
