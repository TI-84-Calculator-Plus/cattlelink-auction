const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const fetch = require('node-fetch');

const app = express();
require('./ivsTokens.cjs')(app);   // IVS stream-token route (GET /api/stream-token)
app.use(cors());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// In-memory lots
let lots = {
  lot1: { currentBid: 410, currentBidder: "", currentBidderID: "", status: "closed", timerRunning: false, startingBid: 410, headCount: 85, avgWeight: 625, timerEnd: null, timerInterval: null, bidHistory: [], adminAdjusted: false },
  lot2: { currentBid: 325, currentBidder: "", currentBidderID: "", status: "closed", timerRunning: false, startingBid: 325, headCount: 74, avgWeight: 750, timerEnd: null, timerInterval: null, bidHistory: [], adminAdjusted: false },
  lot3: { currentBid: 460, currentBidder: "", currentBidderID: "", status: "closed", timerRunning: false, startingBid: 460, headCount: 105, avgWeight: 550, timerEnd: null, timerInterval: null, bidHistory: [], adminAdjusted: false },
  lot4: { currentBid: 380, currentBidder: "", currentBidderID: "", status: "closed", timerRunning: false, startingBid: 380, headCount: 63, avgWeight: 675, timerEnd: null, timerInterval: null, bidHistory: [], adminAdjusted: false },
};

// ---------------------------------------------------------------------------
// TIMER RULES
// The first bid starts the clock at TIMER_DURATION seconds. After that, each bid
// only TOPS UP the clock to a "reset value" (it never cuts time already on the
// clock). The reset value shrinks as bidding goes on, measured from the first bid:
//
//   0 - 15 s     30 s  (full)
//   15 - 120 s   30 s down to 10 s (straight line)
//   120 - 240 s  10 s
//   240 s +       8 s  (floor)
//
// So a last-second bid early in a lot buys about 30 s, but late in a lot it only
// buys 8-10 s. Change the numbers below to tune it.
// ---------------------------------------------------------------------------
const TIMER_DURATION = 30;        // seconds on the clock when the first bid lands
const RESET_FULL_UNTIL = 15;      // seconds into bidding: reset value is still TIMER_DURATION
const RESET_SHRINK_UNTIL = 120;   // reset value reaches RESET_MID_SECONDS here
const RESET_MID_SECONDS = 10;
const RESET_FLOOR_AFTER = 240;    // from here on, the reset value is the floor
const RESET_FLOOR_SECONDS = 8;
const REVOKE_MIN_SECONDS = 15;    // after the admin revokes a bid, leave at least this much time
const MAX_MANUAL_TIMER_SECONDS = 600;  // longest the admin can set the clock to by hand

// What a bid placed `elapsedSec` seconds after the first bid tops the clock up to
function resetValueFor(elapsedSec) {
  if (elapsedSec >= RESET_FLOOR_AFTER) return RESET_FLOOR_SECONDS;
  if (elapsedSec <= RESET_FULL_UNTIL) return TIMER_DURATION;
  if (elapsedSec >= RESET_SHRINK_UNTIL) return RESET_MID_SECONDS;
  const progress = (elapsedSec - RESET_FULL_UNTIL) / (RESET_SHRINK_UNTIL - RESET_FULL_UNTIL);
  return Math.round(TIMER_DURATION - progress * (TIMER_DURATION - RESET_MID_SECONDS));
}

function elapsedSinceFirstBid(lot) {
  return lot && lot.biddingStartedAt ? (Date.now() - lot.biddingStartedAt) / 1000 : 0;
}

// Called on every accepted bid (and after an admin revoke). minSeconds = optional extra floor.
// The value a bid tops the clock up to: the admin's custom minimum if one is set, else the automatic curve.
function currentResetValue(lot) {
  return lot.customMin ? lot.customMin : resetValueFor(elapsedSinceFirstBid(lot));
}

function startLotTimer(lotId, minSeconds = 0) {
  const lot = lots[lotId];
  if (!lot) return;

  const now = Date.now();
  if (!lot.biddingStartedAt) lot.biddingStartedAt = now;   // the first bid starts the clock

  const resetTo = currentResetValue(lot);
  const onClock = (lot.timerRunning && lot.timerEnd) ? Math.max(0, (lot.timerEnd - now) / 1000) : 0;
  const newRemaining = Math.max(onClock, resetTo, minSeconds);   // top up, never cut

  if (lot.timerInterval) {
    clearInterval(lot.timerInterval);
    lot.timerInterval = null;
  }

  lot.timerEnd = now + newRemaining * 1000;
  lot.timerRunning = true;

  console.log(`⏱️ Timer for ${lotId}: ${onClock.toFixed(1)}s on the clock, reset value ${resetTo}s → ${newRemaining.toFixed(1)}s`);
  io.emit('timerTick', { lotId, remaining: Math.ceil(newRemaining), resetTo });   // show the new time right away

  lot.timerInterval = setInterval(() => {
    const remaining = Math.max(0, Math.ceil((lot.timerEnd - Date.now()) / 1000));
    io.emit('timerTick', { lotId, remaining, resetTo: currentResetValue(lot) });

    if (remaining <= 0) {
      clearInterval(lot.timerInterval);
      lot.timerInterval = null;
      lot.timerRunning = false;
      lot.timerEnd = null;
      lot.status = "bidding_closed";
      console.log(`⏰ Timer expired for ${lotId} — closing lot`);
      io.emit('lotBiddingClosed', { lotId });
    }
  }, 1000);
}

function stopLotTimer(lotId) {
  const lot = lots[lotId];
  if (!lot) return;
  if (lot.timerInterval) {
    clearInterval(lot.timerInterval);
    lot.timerInterval = null;
  }
  lot.timerRunning = false;
  lot.timerEnd = null;
}

let auctionState = {
  currentLotIndex: 0,
  phase: 'streamstart'
};

io.on('connection', (socket) => {
  console.log("✅ Client connected:", socket.id);
  console.log("📋 Registering socket handlers for:", socket.id);

  socket.onAny((event, ...args) => {
    if (event !== 'joinLot') {
      console.log(`📨 Event received from ${socket.id}: ${event}`, JSON.stringify(args));
    } else {
      console.log(`🔗 ${socket.id} joined lot: ${args[0]}`);
    }
  });

  // Join a lot
  socket.on('joinLot', (lotId) => {
    console.log(`📍 Client ${socket.id} joining lot: ${lotId}`);

    if (!lots[lotId]) {
      lots[lotId] = { currentBid: 0, currentBidder: "", currentBidderID: "", status: "closed", timerRunning: false, timerEnd: null, timerInterval: null, bidHistory: [], adminAdjusted: false };
    }

    socket.join(lotId);
    console.log(`Current status for ${lotId}:`, lots[lotId].status);

    // ✅ Include adminAdjustment and hasRealBid for late joiners
    // adminAdjustment: true if current bid is below starting bid (floor was lowered)
    // hasRealBid: true if a real bid has been placed above the floor
    socket.emit('bidUpdate', {
      lotId,
      currentBid: lots[lotId].currentBid,
      name: lots[lotId].currentBidder,
      bidderID: lots[lotId].currentBidderID,
      adminAdjustment: lots[lotId].adminAdjusted || false,
      hasRealBid: lots[lotId].bidHistory.length > 0
    });

    if (lots[lotId].timerRunning && lots[lotId].timerEnd) {
      const remaining = Math.max(0, Math.ceil((lots[lotId].timerEnd - Date.now()) / 1000));
      socket.emit('timerTick', { lotId, remaining, resetTo: currentResetValue(lots[lotId]) });
      console.log(`Sent timerTick to late joiner: ${remaining}s remaining`);
    }

    const status = lots[lotId].status;
    if (status === "open") {
      socket.emit('lotOpen', { lotId });
    } else if (status === "bidding_closed") {
      socket.emit('lotBiddingClosed', { lotId });
    } else if (status === "sold") {
      socket.emit('lotSold', {
        lotId,
        winnerName: lots[lotId].winnerName || "",
        finalBid: lots[lotId].finalBid || lots[lotId].currentBid
      });
    } else if (status === "cancelled") {
      socket.emit('lotCancelled', { lotId });
    }
  });

  // Open lot
  socket.on('openLot', (lotId) => {
    console.log(`🟢 OPEN LOT received for: ${lotId}`);
    if (!lots[lotId]) {
      lots[lotId] = { currentBid: 0, currentBidder: "", status: "closed", timerRunning: false, adminAdjusted: false };
    }
    lots[lotId].status = "open";
    console.log(`Broadcasting lotOpen for ${lotId}`);
    io.emit('lotOpen', { lotId });
    auctionState.phase = 'bidding';
    const lotIndex = parseInt(lotId.replace('lot', '')) - 1;
    auctionState.currentLotIndex = lotIndex;
    console.log(`auctionState updated: phase=bidding, lotIndex=${lotIndex}`);
  });

  // Close lot
  socket.on('closeLot', (lotId) => {
    console.log(`🔵 CLOSE LOT received for: ${lotId}`);
    if (!lots[lotId]) return;
    lots[lotId].status = "bidding_closed";
    console.log(`Broadcasting lotBiddingClosed for ${lotId}`);
    io.emit('lotBiddingClosed', { lotId });
  });

  // Sell lot
  socket.on('sellLot', async (lotId) => {
    console.log(`🔴 sellLot handler triggered for: ${lotId}`);
    if (!lots[lotId] || (lots[lotId].status !== 'open' && lots[lotId].status !== 'bidding_closed')) return;

    stopLotTimer(lotId);
    lots[lotId].winnerName = lots[lotId].currentBidder;
    lots[lotId].finalBid = lots[lotId].currentBid;
    lots[lotId].status = 'sold';

    const lot = lots[lotId];

    io.emit('lotSold', {
      lotId,
      winnerName: lot.currentBidder,
      winnerBidderID: lot.currentBidderID,
      finalBid: lot.currentBid
    });

    console.log(`🔨 Lot ${lotId} sold to ${lot.currentBidder}`);

    if (lot.currentBidderID && lot.headCount && lot.avgWeight) {
      const totalValue = (lot.headCount * (lot.avgWeight / 100)) * lot.currentBid;

      try {
        const response = await fetch('https://www.cattlelink.net/_functions/updateUsedCredit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bidderID: lot.currentBidderID,
            amountToAdd: totalValue
          })
        });

        const data = await response.json();
        console.log(`💳 Updated used credit for ${lot.currentBidderID}: +$${totalValue} → Available: $${data.availableCredit}`);

      } catch (err) {
        console.error("Failed to update used credit:", err);
      }
    }
  });

  // Cancel lot
  socket.on('cancelLot', (lotId) => {
    console.log(`⚫ CANCEL LOT received for: ${lotId}`);
    if (!lots[lotId]) return;
    stopLotTimer(lotId);
    lots[lotId].status = "cancelled";
    console.log(`Broadcasting lotCancelled for ${lotId}`);
    io.emit('lotCancelled', { lotId });
  });

  // Scroll to lot
  socket.on('scrollToLot', (data) => {
    console.log(`📜 Scrolling all viewers to lot index: ${data.lotIndex}`);
    auctionState.currentLotIndex = data.lotIndex;
    auctionState.phase = 'preview';
    io.emit('scrollToLot', { lotIndex: data.lotIndex });
  });

  // Control panel manually entering bidding step (no frontend transition needed)
  socket.on('setBiddingPhase', ({ lotIndex, lotId }) => {
    console.log(`🔴 setBiddingPhase: lot ${lotIndex}`);
    auctionState.phase = 'bidding';
    auctionState.currentLotIndex = lotIndex;
  });

  // Stream start
  socket.on('goToStreamStart', () => {
    console.log('🎬 Going to stream start');
    auctionState.phase = 'streamstart';
    auctionState.currentLotIndex = 0;
    io.emit('goToStreamStart');
  });

  // Stream end
  socket.on('goToStreamEnd', () => {
    console.log('🎬 Going to stream end');
    auctionState.phase = 'streamend';
    io.emit('goToStreamEnd');
  });

  // Reset to waiting (kept for backwards compat)
  socket.on('resetToWaiting', () => {
    console.log('⏹ Resetting to stream start');
    auctionState.phase = 'streamstart';
    auctionState.currentLotIndex = 0;
    io.emit('goToStreamStart');
  });

  socket.on('getAuctionState', () => {
    socket.emit('auctionState', auctionState);
  });

  // Reset lot
  socket.on('resetLot', (lotId) => {
    console.log(`🟠 RESET LOT received for: ${lotId}`);
    if (!lots[lotId]) return;
    stopLotTimer(lotId);
    lots[lotId].currentBid = lots[lotId].startingBid;
    lots[lotId].currentBidder = "";
    lots[lotId].currentBidderID = "";
    lots[lotId].status = "closed";
    lots[lotId].timerRunning = false;
    lots[lotId].bidHistory = [];
    lots[lotId].biddingStartedAt = null; // next first bid starts a fresh clock
    lots[lotId].customMin = null;        // back to the automatic reset curve
    lots[lotId].adminAdjusted = false; // ✅ clear on reset
    console.log(`Broadcasting lotReset for ${lotId}`);
    io.emit('lotReset', { lotId });
  });

  // ✅ Lower bid TO a specific amount
  socket.on('lowerBid', ({ lotId, amount }) => {
    console.log(`📉 LOWER BID received for: ${lotId} — setting to $${amount}`);
    if (!lots[lotId]) return;

    const newBid = Math.max(0, amount);
    lots[lotId].currentBid = newBid;
    lots[lotId].currentBidder = "";
    lots[lotId].currentBidderID = "";
    lots[lotId].adminAdjusted = true; // ✅ flag for late joiners

    console.log(`Broadcasting new bid: $${newBid}`);
    io.emit('bidUpdate', { lotId, currentBid: newBid, name: "", bidderID: "", adminAdjustment: true });
  });

  // Manual timer override from the control panel: set the live clock to exactly N seconds
  // (shorter or longer than what is on it now). Only works while a clock is running.
  socket.on('setTimer', ({ lotId, seconds }) => {
    const lot = lots[lotId];
    if (!lot) return;
    const secs = Math.round(Number(seconds));

    if (!Number.isFinite(secs) || secs < 1 || secs > MAX_MANUAL_TIMER_SECONDS) {
      socket.emit('timerSetRejected', { lotId, message: `Enter 1 to ${MAX_MANUAL_TIMER_SECONDS} seconds` });
      return;
    }
    if (lot.status !== 'open' || !lot.timerRunning || !lot.timerEnd) {
      socket.emit('timerSetRejected', { lotId, message: 'No clock is running (it starts with the first bid)' });
      return;
    }

    // The running interval reads lot.timerEnd on every tick, so changing it is enough.
    lot.timerEnd = Date.now() + secs * 1000;
    io.emit('timerTick', { lotId, remaining: secs, resetTo: currentResetValue(lot) });
    io.emit('timerSet', { lotId, seconds: secs });
    console.log(`⏱ Admin set the clock on ${lotId} to ${secs}s`);
  });

  // Custom minimum from the control panel: every later bid tops the clock up to this many seconds
  // (replaces the automatic curve). Send 0 / blank to go back to automatic. Cleared when the lot is reset.
  socket.on('setTimerMin', ({ lotId, seconds }) => {
    const lot = lots[lotId];
    if (!lot) return;
    const secs = (seconds === null || seconds === '' || seconds === undefined) ? 0 : Math.round(Number(seconds));

    if (!Number.isFinite(secs) || secs < 0 || secs > MAX_MANUAL_TIMER_SECONDS) {
      socket.emit('timerSetRejected', { lotId, message: `Enter 1 to ${MAX_MANUAL_TIMER_SECONDS} seconds (or 0 for automatic)` });
      return;
    }

    lot.customMin = secs > 0 ? secs : null;
    io.emit('timerMinSet', { lotId, seconds: lot.customMin });   // null = automatic
    if (lot.timerRunning && lot.timerEnd) {   // refresh the "bid guarantees at least N" line on viewers' timers
      io.emit('timerTick', { lotId, remaining: Math.max(0, Math.ceil((lot.timerEnd - Date.now()) / 1000)), resetTo: currentResetValue(lot) });
    }
    console.log(`⏱ Admin set custom minimum on ${lotId}: ${lot.customMin ? lot.customMin + 's' : 'automatic'}`);
  });

  // Revoke last bid
  socket.on('revokeLastBid', (lotId) => {
    console.log(`↩ REVOKE LAST BID received for: ${lotId}`);
    const lot = lots[lotId];
    if (!lot || lot.bidHistory.length === 0) {
      console.log(`Nothing to revoke on ${lotId}`);
      socket.emit('bidRejected', { message: "No bids to revoke" });
      return;
    }

    // Remove the most recent bid
    lot.bidHistory.pop();

    if (lot.bidHistory.length > 0) {
      // Restore the previous bid
      const prev = lot.bidHistory[lot.bidHistory.length - 1];
      lot.currentBid = prev.amount;
      lot.currentBidder = prev.name;
      lot.currentBidderID = prev.bidderID;
      io.emit('bidUpdate', { lotId, currentBid: prev.amount, name: prev.name, bidderID: prev.bidderID });
      io.emit('bidRevoked', { lotId, currentBid: prev.amount, currentBidder: prev.name });
      startLotTimer(lotId, REVOKE_MIN_SECONDS); // give everyone a fair window after a revoke
      console.log(`↩ Revoked — restored to ${prev.name} at $${prev.amount}`);
    } else {
      // No bids left — back to starting bid with no bidder, stop the timer
      lot.currentBid = lot.startingBid;
      lot.currentBidder = "";
      lot.currentBidderID = "";
      lot.adminAdjusted = false;
      lot.biddingStartedAt = null; // no bids left: the clock starts fresh with the next first bid
      stopLotTimer(lotId);
      io.emit('bidUpdate', { lotId, currentBid: lot.startingBid, name: "", bidderID: "", hasRealBid: false });
      io.emit('bidRevoked', { lotId, currentBid: lot.startingBid, currentBidder: "" });
      console.log(`↩ Revoked — no bids remain, reset to starting bid $${lot.startingBid}`);
    }
  });

  // Place a bid
  socket.on('placeBid', async ({ lotId, bidAmount, name, bidderID, creditLimit }) => {
    console.log(`💰 Bid received: ${name} (${bidderID}) bid $${bidAmount} on ${lotId}`);
    console.log(`💳 Credit check - bidderID: ${bidderID}, creditLimit: ${creditLimit}, type: ${typeof creditLimit}`);

    if (!lots[lotId] || lots[lotId].status !== "open") {
      console.log(`Bid rejected - lot status: ${lots[lotId]?.status}`);
      socket.emit('bidRejected', { message: "Bidding is not open" });
      return;
    }

    if (bidderID) {
      try {
        const lot = lots[lotId];
        const totalLotValue = (lot.headCount * (lot.avgWeight / 100)) * bidAmount;

        if (totalLotValue > creditLimit) {
          const maxBid = (creditLimit / (lot.headCount * (lot.avgWeight / 100))).toFixed(2);
          socket.emit('bidRejected', {
            message: `Bid exceeds your credit limit of $${Number(creditLimit).toLocaleString()}. Max bid for this lot: $${maxBid}/cwt.`
          });
          return;
        }

        const creditResponse = await fetch(`https://www.cattlelink.net/_functions/getAvailableCredit?bidderID=${bidderID}`);
        const creditData = await creditResponse.json();

        if (creditData.success && totalLotValue > creditData.availableCredit) {
          socket.emit('bidRejected', {
            message: `Bid exceeds your available credit. Available: $${creditData.availableCredit.toLocaleString()}. This lot would cost approximately $${totalLotValue.toLocaleString()}.`
          });
          return;
        }

      } catch (err) {
        console.error("Credit check error:", err);
      }
    }

    if (bidAmount > lots[lotId].currentBid) {
      lots[lotId].currentBid = bidAmount;
      lots[lotId].currentBidder = name;
      lots[lotId].currentBidderID = bidderID;
      lots[lotId].timerRunning = true;
      lots[lotId].bidHistory.push({ name, bidderID, amount: bidAmount });
      lots[lotId].adminAdjusted = false; // ✅ clear once a real bid comes in
      io.emit('bidUpdate', { lotId, currentBid: bidAmount, name, bidderID });
      startLotTimer(lotId);
      console.log(`✅ Bid accepted: ${name} (${bidderID}) - $${bidAmount}`);
    } else {
      console.log(`⏭️ Bid too low, silently ignored: $${bidAmount} vs current $${lots[lotId].currentBid}`);
    }
  });

  socket.on('disconnect', () => {
    console.log("❌ Client disconnected:", socket.id);
  });

}); // closes io.on('connection')

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📊 Initial lots:`, lots);
});