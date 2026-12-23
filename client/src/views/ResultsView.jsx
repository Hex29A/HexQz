import { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import Scoreboard from '../components/Scoreboard.jsx';
import { applyTheme } from '../theme.js';
import { getAdminToken } from '../lib/adminToken.js';

export default function ResultsView() {
  const { sessionId } = useParams();
  const navigate = useNavigate();
  const [adminToken] = useState(() => getAdminToken(sessionId));
  const [results, setResults] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    // Before the quiz has finished only the host may read the results.
    const headers = adminToken ? { 'X-Admin-Token': adminToken } : {};
    fetch(`/api/session/${sessionId}/results`, { headers }).then(async r => {
      const data = await r.json();
      if (!r.ok) { setError(data.error || 'Could not load results'); return; }
      setResults(data);
      if (data.themeColor) {
        applyTheme(data.themeColor, data.lightMode);
      }
    }).catch(() => setError('Could not load results'));
  }, [sessionId, adminToken]);

  if (error) return <div className="flex items-center justify-center min-h-screen p-6 text-center">{error}</div>;

  if (!results) return <div className="flex items-center justify-center min-h-screen"><div className="animate-pulse text-xl">Loading results...</div></div>;

  return (
    <div className="max-w-2xl mx-auto p-6">
      {adminToken && (
        <nav className="mb-6 text-sm text-text-secondary">
          <a href="/admin" onClick={(e) => { e.preventDefault(); navigate('/admin'); }} className="hover:text-white transition">Dashboard</a>
          <span className="mx-2">/</span>
          <a href={`/admin/${adminToken}`} onClick={(e) => { e.preventDefault(); navigate(`/admin/${adminToken}`); }} className="hover:text-white transition">Quiz</a>
          <span className="mx-2">/</span>
          <span className="text-white">Results</span>
        </nav>
      )}
      <h1 className="text-3xl font-bold text-center mb-2">{results.quizTitle}</h1>
      <p className="text-text-secondary text-center mb-8">Final Results</p>

      {results.logoUrl && (
        <div className="flex justify-center mb-6">
          <img src={results.logoUrl} alt="" className="max-h-16" />
        </div>
      )}

      <Scoreboard scores={results.scores} breakdown={results.breakdown} />
    </div>
  );
}
