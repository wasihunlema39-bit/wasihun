'use strict';

/**
 * server.js
 * Bingo Express API — integrates Firebase Admin SDK + GamesManager
 *
 * ENV vars expected:
 *   FIREBASE_SERVICE_ACCOUNT  – JSON string of serviceAccountKey.json
 *   PORT                      – (optional) default 3000
 */

const express = require('express');
const cors    = require('cors');
const path    = require('path');
const crypto  = require('crypto');

const { GamesManager, setRecordWeeklyWin } = require('./gameManager');
const { NumbersGameManager } = require('./numbersGameManager');
const { bot, processGatewaySMS } = require('./bot');
const adminBot = require('./adminBotNew');

const ADMIN_WEBHOOK_SECRET = crypto
  .createHmac('sha256', process.env.ADMIN_BOT_TOKEN || '')
  .update('za-bingo-admin-webhook-v1')
  .digest('hex');
// ── Firebase init (graceful if credentials missing) ───────────────────────────
let db = null;
try {
  const admin = require('firebase-admin');
  let serviceAccount;

  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  } else {
    // Try loading from file for local dev
    serviceAccount = require('./serviceAccountKey.json');
  }

  if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: process.env.FIREBASE_DATABASE_URL
  });
}

db = admin.database();
console.log('✅ Firebase Realtime Database connected');
  console.log('✅ Firebase connected');
} catch (e) {
  console.warn('⚠️  Firebase not configured — running in-memory mode:', e.message);
}

// ── App setup ─────────────────────────────────────────────────────────────────
const app    = express();
const gm     = new GamesManager(db);
const numbersGM = new NumbersGameManager(db);
gm.addSimulatedPlayers('5br');
const PORT   = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Admin Telegram webhook. Keep diagnostics limited to update type; never log message text or secrets.
app.post('/telegram/admin/webhook', async (req, res) => {
  const receivedSecret = req.get('X-Telegram-Bot-Api-Secret-Token');
  if (receivedSecret !== ADMIN_WEBHOOK_SECRET) {
    console.error('[Admin webhook] rejected request: secret header mismatch');
    return res.sendStatus(403);
  }

  const update = req.body || {};
  const updateType = update.message ? 'message'
    : update.callback_query ? 'callback_query'
    : update.edited_message ? 'edited_message'
    : 'other';
  console.log('[Admin webhook] update received:', updateType, 'update_id:', update.update_id ?? 'unknown');

  try {
    if (typeof adminBot.processUpdate !== 'function') {
      throw new Error('Telegram bot processUpdate handler is unavailable');
    }
    await Promise.resolve(adminBot.processUpdate(update));
    return res.sendStatus(200);
  } catch (error) {
    console.error('[Admin webhook] update processing failed:', error.stack || error.message);
    return res.sendStatus(500);
  }
});

// ============================================================
// PLAYER — SUBMIT DEPOSIT
// ============================================================

app.post('/api/deposit', async (req, res) => {
  try {
    const { telegramId, amount, sms, method } = req.body || {};

    if (!telegramId || !sms) {
      return res.status(400).json({
        success: false,
        error: 'Missing Telegram ID or payment SMS'
      });
    }

    const playerId = String(telegramId);
    const requestedAmount = Number(amount);

    if (!Number.isFinite(requestedAmount) || requestedAmount < 50) {
      return res.status(400).json({
        success: false,
        error: 'Minimum deposit is 50 Br'
      });
    }

    const playerRef = db.ref(`players/${playerId}`);
    const playerSnapshot = await playerRef.once('value');
    const player = playerSnapshot.val();

    if (!player) {
      return res.status(404).json({
        success: false,
        error: 'Player not found'
      });
    }

    const normalizeDigits = (value) =>
      String(value || '')
        .replace(/[٠-٩]/g, d =>
          String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))
        )
        .replace(/[۰-۹]/g, d =>
          String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))
        );

    const normalizedSms = normalizeDigits(sms);

    const numberMatches =
      normalizedSms.match(
        /\d+(?:[\s,]\d{3})*(?:\.\d{1,2})?/g
      ) || [];

    let parsedAmount = null;

    for (const value of numberMatches) {
      const numericValue = Number(
        value.replace(/[\s,]/g, '')
      );

      if (
        Number.isFinite(numericValue) &&
        numericValue === requestedAmount
      ) {
        parsedAmount = requestedAmount;
        break;
      }
    }

    if (parsedAmount === null) {
      return res.status(400).json({
        success: false,
        error: 'The SMS amount does not match your deposit amount'
      });
    }

    const officialSnapshot =
      await db.ref('officialDeposits').once('value');

    const officialDeposits =
      officialSnapshot.val() || {};

    const compactSms =
      normalizedSms
        .replace(/[\s-]/g, '')
        .toUpperCase();

    let transactionId = null;
    let official = null;

    for (const [id, deposit] of Object.entries(officialDeposits)) {
      if (!deposit) continue;
      if (deposit.status !== 'available') continue;
      if (Number(deposit.amount) !== parsedAmount) continue;

      const compactId =
        String(id)
          .replace(/[\s-]/g, '')
          .toUpperCase();

      if (compactSms.includes(compactId)) {
        transactionId = String(id).toUpperCase();
        official = deposit;
        break;
      }
    }

    if (!transactionId || !official) {
      return res.status(400).json({
        success: false,
        error: 'Payment SMS could not be verified'
      });
    }

    if (
      official.expiresAt &&
      Date.now() > new Date(official.expiresAt).getTime()
    ) {
      return res.status(400).json({
        success: false,
        error: 'This payment SMS has expired'
      });
    }

    if (
      Number(official.amount) !== parsedAmount ||
      String(official.transactionId).toUpperCase() !==
        transactionId.toUpperCase()
    ) {
      return res.status(400).json({
        success: false,
        error: 'The SMS does not match the official payment record'
      });
    }
    // All approved deposits receive a 50% bonus and a 1x rollover.
    const bonusAmount = requestedAmount * 0.50;
    const wageringRequired = requestedAmount + bonusAmount;

    const transactionRef =
      db.ref('transactions').push();

    await transactionRef.set({
      playerId: playerId,
      telegramId: playerId,
      type: 'deposit',
      amount: requestedAmount,
      bonusAmount,
      wageringRequired,
      status: 'approved',
      paymentMethod: method || 'unknown',
      sms: sms,
      transactionId: transactionId,
      officialDepositId: transactionId,
      createdAt: new Date().toISOString(),
      confirmedAt: new Date().toISOString()
    });
    // Credit deposit + bonus to main balance and add rollover atomically.
    // The separate referral bonus balance is deliberately left unchanged.
    const depositPlayerRef = db.ref(`players/${playerId}`);
    const balanceResult = await depositPlayerRef.transaction(current => {
      if (!current) return current;
      return {
        ...current,
        balance: Number(current.balance || 0) + wageringRequired,
        depositWageringRemaining:
          Number(current.depositWageringRemaining || 0) + wageringRequired
      };
    });

    if (!balanceResult.committed) {
      throw new Error('Could not safely credit deposit and bonus');
    }

    const newBalance = Number(balanceResult.snapshot.val()?.balance || 0);
    const newBonusBalance = Number(
      balanceResult.snapshot.val()?.referralBonusBalance || 0
    );

    await db
      .ref(`officialDeposits/${transactionId}`)
      .update({
        status: 'used',
        usedBy: playerId,
        usedTransaction: transactionRef.key,
        usedAt: new Date().toISOString()
      });

    return res.json({
  success: true,
  message: 'Deposit approved successfully',
  transactionId: transactionId,
  newBalance: newBalance,
  bonusAmount: bonusAmount,
  wageringRequired: wageringRequired,
  newBonusBalance: newBonusBalance
});

  } catch (error) {
    console.error('❌ Player deposit error:', error);

    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ============================================================
// PLAYER — SUBMIT WITHDRAWAL
// ============================================================

app.post('/api/withdraw', async (req, res) => {
  try {
    const { telegramId, amount, method, account } = req.body || {};

    if (!db) {
      return res.status(500).json({
        success: false,
        message: 'Firebase is not connected'
      });
    }

    if (!telegramId) {
      return res.status(400).json({
        success: false,
        message: 'Player ID required'
      });
    }

    const playerId = String(telegramId);
    const requestedAmount = Number(amount);

    if (!Number.isFinite(requestedAmount) || requestedAmount < 30) {
      return res.status(400).json({
        success: false,
        message: 'Minimum withdrawal is 30 Br'
      });
    }

    if (!account) {
      return res.status(400).json({
        success: false,
        message: 'Account number required'
      });
    }

    const allowedMethods = ['cbeBirr', 'telebirr', 'cbe'];

    if (!allowedMethods.includes(method)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid withdrawal method'
      });
    }

    const playerRef = db.ref(`players/${playerId}`);
    const playerSnapshot = await playerRef.once('value');
    const player = playerSnapshot.val();

    if (!player) {
      return res.status(404).json({
        success: false,
        message: 'Player not found'
      });
    }

    const currentBalance = Number(player.balance || 0);
    const depositWageringRemaining = Math.max(
      0,
      Number(player.depositWageringRemaining || 0)
    );
    const withdrawableBalance = Math.max(
      0,
      currentBalance - depositWageringRemaining
    );

    // Allow a player to withdraw unlocked winnings after a win, even before
    // the legacy four-game threshold. Keep that threshold if no winnings are free.
    const gamesPlayed = Number(player.gamesPlayed ?? player.games_played ?? 0);
    if (
      (!Number.isFinite(gamesPlayed) || gamesPlayed < 4) &&
      withdrawableBalance <= 0
    ) {
      return res.status(400).json({
        success: false,
        cancelled: true,
        message: 'ገንዘብ ለማውጣት ከመጠየቅዎ በፊት ቢያንስ 4 ጨዋታዎችን መጫወት አለብዎት።',
        gamesPlayed: Math.max(0, Number.isFinite(gamesPlayed) ? gamesPlayed : 0),
        requiredGames: 4
      });
    }

    if (requestedAmount > withdrawableBalance) {
      return res.status(400).json({
        success: false,
        message: `Only ${withdrawableBalance.toFixed(2)} Br is currently withdrawable. Deposit and bonus wagering is still in progress.`,
        withdrawableBalance,
        depositWageringRemaining
      });
    }

    if (currentBalance - requestedAmount < 50) {
      return res.status(400).json({
        success: false,
        message: 'You must leave at least 50 Br in your balance'
      });
    }

    const newBalance = currentBalance - requestedAmount;

    await playerRef.child('balance').set(newBalance);

    const transactionRef = db.ref('transactions').push();

    await transactionRef.set({
      playerId: playerId,
      telegramId: playerId,
      type: 'withdrawal',
      amount: requestedAmount,
      withdrawSource: 'main',
      mainAmount: requestedAmount,
      status: 'pending',
      balanceDeducted: true,
      paymentMethod: method,
      withdrawalPhone: String(account).trim(),
      firstName: method === 'cbe'
        ? (player.first_name || '')
        : '',
      createdAt: new Date().toISOString()
    });

    return res.json({
      success: true,
      message: 'Withdrawal submitted successfully',
      transactionId: transactionRef.key,
      remainingBalance: newBalance
    });

  } catch (error) {
    console.error('❌ Player withdrawal error:', error);

    return res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }
});

// ============================================================
// PLAYER — WALLET HISTORY
// ============================================================
app.get('/api/wallet-history/:telegramId', async (req, res) => {
  try {
    const telegramId = String(req.params.telegramId);

    const snapshot = await db
      .ref('transactions')
      .orderByChild('telegramId')
      .equalTo(telegramId)
      .once('value');

    const allTransactions = snapshot.val() || {};

    const type = req.query.type;

    const transactions = Object.values(allTransactions)
      .filter(tx => !type || tx.type === type)
      .sort((a, b) =>
        new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
      );

    res.json({
      success: true,
      transactions
    });

  } catch (error) {
    console.error('Wallet history error:', error);
    res.status(500).json({
      success: false,
      error: 'Unable to load wallet history.'
    });
  }
});

app.use(express.static(path.join(__dirname, '..')));

// ── Health check ─────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.status(200).send('ZA Bingo server is alive');
});

// ============================================================
// ADMIN LOGIN
// ============================================================

app.post('/api/admin/login', (req, res) => {

  const { password } = req.body || {};
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (!adminPassword) {
    return res.status(500).json({
      success: false,
      message: 'ADMIN_PASSWORD is not configured'
    });
  }

  if (!password || password !== adminPassword) {
    return res.status(401).json({
      success: false,
      message: 'Invalid admin password'
    });
  }

  res.json({
    success: true,
    message: 'Admin login successful'
  });

});

// ============================================================
// ADMIN — ADD BALANCE
// ============================================================

app.post('/api/admin/add-balance', async (req, res) => {

  try {
    const { password, playerId, amount } = req.body || {};
    const adminPassword = process.env.ADMIN_PASSWORD;

    // Check admin password
    if (!adminPassword || password !== adminPassword) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    if (!playerId || typeof playerId !== 'string' && typeof playerId !== 'number') {
      return res.status(400).json({
        success: false,
        message: 'Player ID required'
      });
    }

    const rawAmount = Number(amount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 10000000) {
      return res.status(400).json({
        success: false,
        message: 'Amount must be greater than 0 and no more than 10,000,000 Br'
      });
    }

    const addAmount = Math.round(rawAmount * 100) / 100;
    if (addAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid amount'
      });
    }

    if (!db) {
      return res.status(500).json({
        success: false,
        message: 'Firebase is not connected'
      });
    }

    const playerRef = db.ref(`players/${String(playerId)}`);
    const playerSnapshot = await playerRef.once('value');
    if (!playerSnapshot.exists()) {
      return res.status(404).json({
        success: false,
        message: 'Player not found'
      });
    }

    // Atomic update prevents concurrent admin credits from overwriting each other.
    const balanceRef = playerRef.child('balance');
    const balanceResult = await balanceRef.transaction(current => {
      const currentBalance = current === null ? 0 : Number(current);
      if (!Number.isFinite(currentBalance) || currentBalance < 0) return;
      return Math.round((currentBalance + addAmount) * 100) / 100;
    });

    if (!balanceResult.committed) {
      return res.status(409).json({
        success: false,
        message: 'Balance could not be updated. Please check the player balance and try again.'
      });
    }

    const newBalance = Number(balanceResult.snapshot.val());
    const previousBalance = Math.round((newBalance - addAmount) * 100) / 100;

    // Save admin transaction after the balance commit.
    const transactionRef = db.ref('transactions').push();
    await transactionRef.set({
      type: 'admin_add_balance',
      playerId: String(playerId),
      amount: addAmount,
      previousBalance,
      newBalance,
      status: 'completed',
      createdAt: new Date().toISOString()
    });

    return res.json({
      success: true,
      message: 'Balance added successfully',
      previousBalance,
      newBalance
    });

  } catch (error) {
    console.error('❌ Admin add balance error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error'
    });
  }

});
// ============================================================
// ADMIN — APPROVE TRANSACTION
// ============================================================

app.post('/api/admin/approve-transaction', async (req, res) => {

  try {

    const {
      password,
      transactionId
    } = req.body || {};

    const adminPassword = process.env.ADMIN_PASSWORD;

    // Check admin password
    if (!adminPassword || password !== adminPassword) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    if (!transactionId) {
      return res.status(400).json({
        success: false,
        message: 'Transaction ID required'
      });
    }

    if (!db) {
      return res.status(500).json({
        success: false,
        message: 'Firebase is not connected'
      });
    }

    const transactionRef =
      db.ref(`transactions/${transactionId}`);

    const snapshot =
      await transactionRef.once('value');

    const transaction =
      snapshot.val();

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    // Already approved
    if (
      String(transaction.status).toLowerCase() ===
      'approved'
    ) {
      return res.status(400).json({
        success: false,
        message: 'Transaction already approved'
      });
    }

    // Only pending transactions
    if (
      String(transaction.status).toLowerCase() !==
      'pending'
    ) {
      return res.status(400).json({
        success: false,
        message: 'Only pending transactions can be approved'
      });
    }

    // ========================================================
    // APPROVE TRANSACTION
    // ========================================================

    await transactionRef.update({

      status: 'approved',

      approvedAt:
        new Date().toISOString()

    });

    // ========================================================
    // SEND TELEGRAM NOTIFICATION
    // ========================================================

    if (transaction.telegramId) {

      try {

        const playerRef =
          db.ref(`players/${transaction.telegramId}`);

        const playerSnapshot =
          await playerRef.once('value');

        const player =
          playerSnapshot.val();

        const remainingBalance =
          Number(player?.balance || 0);

        await bot.sendMessage(
          String(transaction.telegramId),

          `✅ *Withdrawal approved!*\n\n` +
          `💰 Amount: ${Number(transaction.amount)} Br\n` +
          `📱 Phone: ${transaction.withdrawalPhone || 'N/A'}\n\n` +
          `💰 Remaining balance: ${remainingBalance} Br`,

          {
            parse_mode: 'Markdown'
          }
        );

        console.log(
          `📨 Withdrawal approval notification sent to ${transaction.telegramId}`
        );

      } catch (telegramError) {

        console.error(
          '⚠️ Transaction approved, but Telegram notification failed:',
          telegramError
        );

      }

    } else {

      console.log(
        '⚠️ Transaction has no telegramId — notification not sent'
      );

    }

    // ========================================================
    // RESPONSE
    // ========================================================

    return res.json({
      success: true,
      message: 'Transaction approved successfully'
    });

  } catch (error) {

    console.error(
      '❌ Approve transaction error:',
      error
    );

    return res.status(500).json({
      success: false,
      message: 'Server error'
    });

  }

});

// ============================================================
// NUMBERS GAME API
// ============================================================

// GET Numbers game state
app.get('/api/numbers/state', async (req, res) => {
  try {
    const playerId = req.query.playerId || null;

    const state = await numbersGM.getState(playerId);

    if (!state) {
      return err(res, 'Numbers game not available', 503);
    }

    ok(res, { state });
  } catch (e) {
    console.error('❌ Numbers state error:', e);w2wesew3dfes3aq
    err(res, e.message);
  }
});

// POST buy Numbers ticket
app.post('/api/numbers/ticket', async (req, res) => {
  try {
    const { playerId, numbers, stake } = req.body || {};

    if (!playerId) {
      return err(res, 'playerId required');
    }

    if (!Array.isArray(numbers)) {
      return err(res, 'numbers[] required');
    }

    if (stake === undefined || stake === null) {
      return err(res, 'stake required');
    }

    const result = await numbersGM.buyTicket(
      String(playerId),
      numbers,
      Number(stake)
    );

    ok(res, result);
  } catch (e) {
    console.error('❌ Numbers ticket error:', e);
    err(res, e.message);
  }
});

// GET Numbers player history
app.get('/api/numbers/history', async (req, res) => {
  try {
    const playerId = String(req.query.playerId || '').trim();

    if (!playerId) {
      return err(res, 'playerId required');
    }

    const snapshot = await db
      .ref(`numbers/playerHistory/${playerId}`)
      .once('value');

    const history = snapshot.val() || {};

    const games = Object.values(history)
      .sort((a, b) => Number(b.roundNumber) - Number(a.roundNumber))
      .slice(0, 30);

    ok(res, { history: games });

  } catch (e) {
    console.error('❌ Numbers history error:', e);
    err(res, e.message);
  }
});

// ── Helper ────────────────────────────────────────────────────────────────────
const ok  = (res, data)  => res.json({ success: true,  ...data });
const err = (res, msg, code = 400) => res.status(code).json({ success: false, error: msg });

app.get('/api/admin/sim-settings', (req, res) => {
  ok(res, {
    settings: gm.simPlayerSettings
  });
});

app.post('/api/admin/sim-settings', (req, res) => {
  const { settings } = req.body || {};

  if (!settings) {
    return err(res, 'Settings required');
  }

  gm.simPlayerSettings = {
    '5br': Math.max(0, Number(settings['5br'] || 0)),
    '10br': Math.max(0, Number(settings['10br'] || 0)),
    '20br': Math.max(0, Number(settings['20br'] || 0))
  };

  ok(res, {
    settings: gm.simPlayerSettings
  });
});
// ============================================================
// ADMIN — MASTER SIMULATED PLAYERS ON/OFF
// ============================================================

// Default: SIMULATORS ON
if (typeof gm.simulatorsEnabled !== 'boolean') {
  gm.simulatorsEnabled = true;
}

// GET current simulator master status
app.get('/api/admin/simulators-status', (req, res) => {
  ok(res, {
    enabled: gm.simulatorsEnabled
  });
});

// Toggle simulator master switch
app.post('/api/admin/simulators-toggle', (req, res) => {

  gm.simulatorsEnabled =
    !gm.simulatorsEnabled;

  console.log(
    gm.simulatorsEnabled
      ? '🤖 SIMULATORS ENABLED'
      : '🛑 SIMULATORS DISABLED'
  );

  ok(res, {
    enabled: gm.simulatorsEnabled
  });
});

// ── Routes ────────────────────────────────────────────────────────────────────

// GET /api/cartelas — return all 300 cartelas
app.get('/api/cartelas', async (req, res) => {
  try {
    const cartelas = await gm.getCartelas();
    ok(res, { cartelas });
  } catch (e) { err(res, e.message); }
});

// GET /api/rooms — list all 3 rooms
app.get('/api/rooms', (req, res) => {
  ok(res, { rooms: gm.getAllRooms() });
});

// GET /api/tournament/leaderboard
app.get('/api/tournament/leaderboard', async (req, res) => {
  try {

    const type = req.query.type === 'weekly'
      ? 'weekly'
      : 'daily';

    const leaderboard =
      await gm.getTournamentLeaderboard(type);

    ok(res, {
      leaderboard,
      type
    });

  } catch (e) {

    res.status(500).json({
      success: false,
      error: e.message
    });

  }
});

// GET /api/rooms/:roomId — single room state
app.get('/api/rooms/:roomId', (req, res) => {
  const room = gm.getRoom(req.params.roomId);
  if (!room) return err(res, 'Room not found', 404);
  ok(res, { room: room.toJSON() });
});

// POST /api/player — get or create player
// body: { playerId, name }
app.post('/api/player', async (req, res) => {
  const { playerId, name, username } = req.body || {};

  if (!playerId) {
    return err(res, 'Telegram player ID required');
  }

  try {
    const player = await gm.getOrCreatePlayer(
  String(playerId),
  name || 'Player',
  username || ''
);

    ok(res, { player });
  } catch (e) {
    err(res, e.message);
  }
});

// GET /api/player/:playerId
app.get('/api/player/:playerId', async (req, res) => {
  try {
    const player = await gm.getOrCreatePlayer(req.params.playerId, 'Player');
    ok(res, { player });
  } catch (e) { err(res, e.message); }
});

// POST /api/rooms/:roomId/join
// body: { playerId, cartelaIds: string[] }
app.post('/api/rooms/:roomId/join', async (req, res) => {
  const { playerId, cartelaIds } = req.body || {};
  if (!playerId || !Array.isArray(cartelaIds)) {
    return err(res, 'playerId and cartelaIds[] required');
  }
  try {
    const player = await gm.getOrCreatePlayer(playerId, 'Player');
    const room   = await gm.joinRoom(req.params.roomId, player, cartelaIds);
    ok(res, { room });
  } catch (e) { err(res, e.message); }
});

// POST /api/rooms/:roomId/cancel-countdown
// body: { playerId }
app.post('/api/rooms/:roomId/cancel-countdown', async (req, res) => {
  const { playerId } = req.body || {};

  if (!playerId) {
    return err(res, 'playerId required');
  }

  try {
    const room = await gm.cancelCountdown(
      req.params.roomId,
      playerId
    );

    ok(res, { room });
  } catch (e) {
    err(res, e.message);
  }
});
// POST /api/rooms/:roomId/leave-game
// body: { playerId }
app.post('/api/rooms/:roomId/leave-game', async (req, res) => {
  const { playerId } = req.body || {};

  if (!playerId) {
    return err(res, 'playerId required');
  }

  try {
    const room = await gm.leaveGame(
      req.params.roomId,
      playerId
    );

    ok(res, { room });
  } catch (e) {
    err(res, e.message);
  }
});

// POST /api/rooms/:roomId/start-game
app.post('/api/rooms/:roomId/start-game', async (req, res) => {
  const { playerId } = req.body || {};

  if (!playerId) {
    return err(res, 'playerId required');
  }

  try {
    const game = await gm.startGameFromClient(
      req.params.roomId,
      playerId
    );

    ok(res, { game });
  } catch (e) {
    err(res, e.message);
  }
});

// GET /api/game/:roomId — alias for room state (frontend polling)
app.get('/api/game/:roomId', (req, res) => {
  const room = gm.getRoom(req.params.roomId);
  if (!room) return err(res, 'Room not found', 404);
  ok(res, { game: room.toJSON() });
});

// POST /api/rooms/:roomId/bingo
// body: { playerId, cartelaId }
app.post('/api/rooms/:roomId/bingo', async (req, res) => {
  const { playerId, cartelaId } = req.body || {};
  if (!playerId || !cartelaId) return err(res, 'playerId and cartelaId required');
  try {
    const result = await gm.claimBingo(req.params.roomId, playerId, cartelaId);
    ok(res, { game: result, winner: result.winner });
  } catch (e) { err(res, e.message); }
});
// ============================================================
// SMS GATEWAY TEST
// ============================================================

app.post('/api/sms', async (req, res) => {
  try {

    console.log('📩 SMS RECEIVED FROM SMS GATE:');
    console.log(JSON.stringify(req.body, null, 2));

    const sender =
      req.body.sender ||
      req.body.payload?.sender ||
      '';

    const message =
      req.body.message ||
      req.body.payload?.message ||
      '';

    if (!message) {
      return res.status(400).json({
        success: false,
        error: 'No SMS message'
      });
    }

    const forwardedText =
      `From: ${sender}\n` +
      `Time: ${new Date().toISOString()}\n` +
      message;

    await processGatewaySMS(forwardedText);

    res.json({
      success: true
    });

  } catch (error) {

    console.error(
      '❌ Gateway SMS error:',
      error
    );

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Maintenance / frontend
app.get('*', async (req, res) => {
  try {
    const snapshot = await db.ref('maintenance/enabled').once('value');
    const maintenanceOn = snapshot.val() === true;

    if (maintenanceOn) {
      return res.sendFile(
        path.resolve(__dirname, '..', 'maintenance.html')
      );
    }

    return res.sendFile(
      path.resolve(__dirname, '..', 'index.html')
    );

  } catch (error) {
    console.error('❌ Maintenance check error:', error);

    return res.sendFile(
      path.resolve(__dirname, '..', 'index.html')
    );
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🎱 Bingo server running on http://localhost:${PORT}`);

  const publicBaseUrl = (process.env.RENDER_EXTERNAL_URL || 'https://wasihun.onrender.com')
    .replace(/\/$/, '');
  const webhookUrl = publicBaseUrl + '/telegram/admin/webhook';

  adminBot.setWebHook(webhookUrl, {
    secret_token: ADMIN_WEBHOOK_SECRET,
    drop_pending_updates: false
  }).then(() => {
    console.log('[Admin webhook] Telegram webhook configured.');
  }).catch(error => {
    console.error('[Admin webhook] configuration failed:', error.message);
  });
});

module.exports = app;
