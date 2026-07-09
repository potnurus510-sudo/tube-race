require('dotenv').config();
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'f1_tube_race_secret_2024';
const ADMIN_SECRET = process.env.ADMIN_SECRET || 'admin123';
const MERCHANT_UPI_ID = process.env.UPI_ID || 'yourupi@upi';
const DATA_FILE = path.join(__dirname, 'data.json');

// ---------- Database ----------
let db = {
  users: [],
  purchases: [],
  matches: [],
  pendingDeposits: [],
  pendingWithdrawals: [],
};

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      db.users = parsed.users || [];
      db.purchases = parsed.purchases || [];
      db.matches = parsed.matches || [];
      db.pendingDeposits = parsed.pendingDeposits || [];
      db.pendingWithdrawals = parsed.pendingWithdrawals || [];
    }
  } catch (e) { console.warn('Fresh database'); }
}
function saveData() { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); }
loadData();

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'frontend')));

// ---------- Middleware ----------
function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ message: 'No token' });
  try {
    const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
    req.user = db.users.find(u => u.id === decoded.userId);
    if (!req.user) return res.status(401).json({ message: 'User not found' });
    next();
  } catch (err) { return res.status(401).json({ message: 'Invalid token' }); }
}

// ---------- Auth ----------
app.post('/api/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ message: 'All fields required' });
  if (password.length < 6) return res.status(400).json({ message: 'Min 6 chars' });
  if (db.users.find(u => u.email === email)) return res.status(409).json({ message: 'Email exists' });
  const hash = await bcrypt.hash(password, 10);
  const user = { id: uuidv4(), name, email, password: hash, balance: 0, createdAt: new Date().toISOString() };
  db.users.push(user);
  saveData();
  const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '7d' });
  const { password: _, ...safe } = user;
  res.status(201).json({ token, user: safe });
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;
  const user = db.users.find(u => u.email === email);
  if (!user) return res.status(401).json({ message: 'Invalid credentials' });
  if (!(await bcrypt.compare(password, user.password))) return res.status(401).json({ message: 'Invalid credentials' });
  const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '7d' });
  const { password: _, ...safe } = user;
  res.json({ token, user: safe });
});

// ---------- Health ----------
app.get('/api/health', (req, res) => res.json({ status: 'ok', upi: MERCHANT_UPI_ID }));

// ---------- Current Match (hides betCounts from users) ----------
app.get('/api/current-match', (req, res) => {
  const activeMatch = db.matches.find(m => m.status !== 'closed');
  if (!activeMatch) return res.json({ active: false });

  // Auto‑transition from upcoming → live
  if (activeMatch.status === 'upcoming' && new Date(activeMatch.startTime) <= new Date()) {
    activeMatch.status = 'live';
    saveData();
  }

  // Auto‑settle after 5 seconds of being live (if not already closed)
  if (activeMatch.status === 'live') {
    const liveSince = new Date(activeMatch.startTime).getTime() + 10000; // startTime was countdown end
    if (Date.now() > liveSince + 5000) {
      settleMatch(activeMatch);
    }
  }

  const winnerToSend = (activeMatch.status === 'live' || activeMatch.status === 'closed') ? activeMatch.winner : null;

  res.json({
    active: true,
    match: {
      id: activeMatch.id,
      status: activeMatch.status,
      startTime: activeMatch.startTime,
      winner: winnerToSend,
    },
  });
});

// ---------- Place Bet (any amount ≥ ₹100) ----------
app.post('/api/place-bet', authMiddleware, (req, res) => {
  const { matchId, option, amount } = req.body;
  if (!matchId || !['red', 'green'].includes(option)) return res.status(400).json({ message: 'Invalid option' });
  const betAmount = Number(amount);
  if (!betAmount || betAmount < 100) return res.status(400).json({ message: 'Minimum bet is ₹100' });

  const match = db.matches.find(m => m.id === matchId);
  if (!match) return res.status(404).json({ message: 'Match not found' });
  if (match.status !== 'upcoming') return res.status(400).json({ message: 'Betting closed' });

  if (db.purchases.find(p => p.userId === req.user.id && p.matchId === matchId)) {
    return res.status(400).json({ message: 'Already bet on this match' });
  }

  if (req.user.balance < betAmount) return res.status(400).json({ message: 'Insufficient balance' });

  req.user.balance -= betAmount;
  db.purchases.push({
    id: uuidv4(),
    userId: req.user.id,
    matchId,
    option,
    amount: betAmount,
    status: 'active',
    purchasedAt: new Date().toISOString(),
  });
  match.betCounts = match.betCounts || { red: 0, green: 0 };
  match.betCounts[option] += 1;
  saveData();

  res.json({ message: 'Bet placed!', option, amount: betAmount, balance: req.user.balance });
});

// ---------- Manual UPI Deposit ----------
app.post('/api/deposit/submit', authMiddleware, (req, res) => {
  const { amount, txnId } = req.body;
  if (!amount || amount < 100) return res.status(400).json({ message: 'Minimum deposit ₹100' });
  if (!txnId?.trim()) return res.status(400).json({ message: 'Transaction ID required' });
  const deposit = {
    id: uuidv4(),
    userId: req.user.id,
    userName: req.user.name,
    userEmail: req.user.email,
    amount: Number(amount),
    txnId: txnId.trim(),
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  db.pendingDeposits.push(deposit);
  saveData();
  res.json({ message: 'Deposit request submitted. Awaiting admin approval.', depositId: deposit.id });
});

app.get('/api/admin/deposits', (req, res) => {
  if (req.query.secret !== ADMIN_SECRET) return res.status(403).json({ message: 'Unauthorized' });
  res.json({ deposits: db.pendingDeposits.filter(d => d.status === 'pending') });
});

app.post('/api/admin/deposit/action', (req, res) => {
  const { secret, depositId, action } = req.body;
  if (secret !== ADMIN_SECRET) return res.status(403).json({ message: 'Unauthorized' });
  const deposit = db.pendingDeposits.find(d => d.id === depositId);
  if (!deposit) return res.status(404).json({ message: 'Deposit not found' });
  if (deposit.status !== 'pending') return res.status(400).json({ message: 'Already processed' });
  if (action === 'approve') {
    deposit.status = 'approved';
    const user = db.users.find(u => u.id === deposit.userId);
    if (user) user.balance = (user.balance || 0) + deposit.amount;
    saveData();
    return res.json({ message: `Deposit approved. ₹${deposit.amount} credited to ${deposit.userName}` });
  } else if (action === 'reject') { deposit.status = 'rejected'; saveData(); return res.json({ message: 'Deposit rejected.' }); }
  else { return res.status(400).json({ message: 'Invalid action.' }); }
});

// ---------- Withdrawal (0% fee) ----------
app.post('/api/withdraw/request', authMiddleware, (req, res) => {
  const { amount, upiId } = req.body;
  if (!amount || amount <= 0) return res.status(400).json({ message: 'Invalid amount' });
  if (!upiId?.trim()) return res.status(400).json({ message: 'Your UPI ID is required' });
  if (req.user.balance < amount) return res.status(400).json({ message: 'Insufficient balance' });
  const withdrawal = {
    id: uuidv4(),
    userId: req.user.id,
    userName: req.user.name,
    userEmail: req.user.email,
    upiId: upiId.trim(),
    amount: Number(amount),
    netAmount: amount,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  db.pendingWithdrawals.push(withdrawal);
  req.user.upiId = upiId.trim();
  saveData();
  res.json({ message: 'Withdrawal request submitted. Awaiting admin approval.', withdrawalId: withdrawal.id });
});

app.get('/api/admin/withdrawals', (req, res) => {
  if (req.query.secret !== ADMIN_SECRET) return res.status(403).json({ message: 'Unauthorized' });
  res.json({ withdrawals: db.pendingWithdrawals.filter(w => w.status === 'pending') });
});

app.post('/api/admin/withdrawal/action', (req, res) => {
  const { secret, withdrawalId, action } = req.body;
  if (secret !== ADMIN_SECRET) return res.status(403).json({ message: 'Unauthorized' });
  const withdrawal = db.pendingWithdrawals.find(w => w.id === withdrawalId);
  if (!withdrawal) return res.status(404).json({ message: 'Withdrawal not found' });
  if (withdrawal.status !== 'pending') return res.status(400).json({ message: 'Already processed' });
  if (action === 'approve') {
    withdrawal.status = 'approved';
    const user = db.users.find(u => u.id === withdrawal.userId);
    if (user) { user.balance = (user.balance || 0) - withdrawal.amount; if (user.balance < 0) user.balance = 0; }
    saveData();
    return res.json({ message: `Withdrawal approved. Send ₹${withdrawal.netAmount} to ${withdrawal.upiId}`, netAmount: withdrawal.netAmount, upiId: withdrawal.upiId });
  } else if (action === 'reject') { withdrawal.status = 'rejected'; saveData(); return res.json({ message: 'Withdrawal rejected.' }); }
  else { return res.status(400).json({ message: 'Invalid action.' }); }
});

// ---------- Automatic Match Creation ----------
// Helper: create a new upcoming match
function createNewMatch() {
  const winner = Math.random() < 0.5 ? 'red' : 'green';
  const match = {
    id: 'match_' + uuidv4().slice(0, 8),
    startTime: new Date(Date.now() + 10000).toISOString(),   // 10 seconds from now
    status: 'upcoming',
    winner: winner,          // predetermined winner (for the auto‑settle)
    betCounts: { red: 0, green: 0 },
  };
  db.matches.push(match);
  // Close any previous matches that are still open
  db.matches.forEach(m => {
    if (m.id !== match.id && m.status !== 'closed') m.status = 'closed';
  });
  saveData();
  return match;
}

// Helper: settle match
function settleMatch(match) {
  if (match.status === 'closed') return;
  match.status = 'closed';
  const winner = match.winner;
  if (!winner) return;

  const allBets = db.purchases.filter(p => p.matchId === match.id && p.status === 'active');
  const winningBets = allBets.filter(b => b.option === winner);
  if (allBets.length === 0) { saveData(); return; }

  const totalPool = allBets.reduce((sum, b) => sum + b.amount, 0);
  const totalWinningAmount = winningBets.reduce((sum, b) => sum + b.amount, 0);

  winningBets.forEach(b => {
    const share = totalWinningAmount > 0 ? Math.floor((b.amount / totalWinningAmount) * totalPool) : 0;
    b.status = 'won';
    b.winningAmount = share;
    const user = db.users.find(u => u.id === b.userId);
    if (user) user.balance = (user.balance || 0) + share;
  });

  allBets.filter(b => b.option !== winner).forEach(b => { b.status = 'lost'; b.winningAmount = 0; });
  saveData();

  // After settling, create a new match after a short delay
  setTimeout(() => {
    if (!db.matches.find(m => m.status === 'upcoming' || m.status === 'live')) {
      createNewMatch();
    }
  }, 3000);
}

// Initially create a match if none exists
if (!db.matches.find(m => m.status !== 'closed')) {
  createNewMatch();
}

// ---------- Admin: Manual Set Winner (override) ----------
app.post('/api/admin/set-result', (req, res) => {
  const { secret, matchId, winner } = req.body;
  if (secret !== ADMIN_SECRET) return res.status(403).json({ message: 'Unauthorized' });
  const match = db.matches.find(m => m.id === matchId);
  if (!match) return res.status(404).json({ message: 'Match not found' });
  if (match.status === 'closed') return res.status(400).json({ message: 'Match already closed' });

  match.winner = winner;
  settleMatch(match);
  res.json({ message: 'Winner set manually. Payouts distributed.' });
});

// ---------- Admin: View Bets ----------
app.get('/api/admin/bets', (req, res) => {
  const { secret, matchId } = req.query;
  if (secret !== ADMIN_SECRET) return res.status(403).json({ message: 'Unauthorized' });
  const bets = db.purchases
    .filter(p => p.matchId === matchId)
    .map(p => {
      const user = db.users.find(u => u.id === p.userId);
      return { id: p.id, userName: user?.name || 'Unknown', userEmail: user?.email || '', option: p.option, amount: p.amount, status: p.status, purchasedAt: p.purchasedAt };
    });
  res.json({ matchId, bets });
});

// ---------- Wallet ----------
app.get('/api/wallet', authMiddleware, (req, res) => res.json({ balance: req.user.balance }));

// ---------- Serve Frontend ----------
app.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'frontend', 'index.html')));

app.listen(PORT, () => {
  console.log(`🏎️ F1 Tube Race Arena running on http://localhost:${PORT}`);
  console.log(`💳 UPI: ${MERCHANT_UPI_ID}`);
  // Ensure a match is always available
  if (!db.matches.find(m => m.status !== 'closed')) {
    createNewMatch();
  }
});