let gameId = null;
let playerName = null;
let socket = null;
let fuseTurn = null;
let boomUntil = 0;
let boomPlayer = null;
let lastRoomState = null;
let joining = false;
let pendingSubmission = null;
let typingTimer = null;
let localFeedbackTimer = null;
let currentTyping = null;
const playerFeedback = new Map();
const playerRows = new Map();
const rowFeedbackTimers = new Map();

const el = (id) => document.getElementById(id);

function logLine(text, type = '') {
  const li = document.createElement('li');
  li.textContent = text;
  li.className = type;
  el('log-empty').hidden = true;
  el('log').prepend(li);
}

function isMyTurn(state) {
  return state.status === 'in_progress' && state.current_player === playerName;
}

function lightShake(element) {
  element.animate([
    {transform: 'translateX(0)'}, {transform: 'translateX(-2px)'},
    {transform: 'translateX(2px)'}, {transform: 'translateX(-1px)'},
    {transform: 'translateX(0)'},
  ], {duration: 220, easing: 'ease-out'});
}

function clearLocalFeedback() {
  clearTimeout(localFeedbackTimer);
  localFeedbackTimer = null;
  el('word-input').classList.remove('rejected');
  el('word-input').removeAttribute('aria-invalid');
  el('prompt-card').classList.remove('accepted');
  el('prompt-feedback').hidden = true;
}

function resetWordFeedback() {
  clearTimeout(typingTimer);
  typingTimer = null;
  clearLocalFeedback();
  for (const timer of rowFeedbackTimers.values()) clearTimeout(timer);
  rowFeedbackTimers.clear();
  playerFeedback.clear();
  playerRows.clear();
  currentTyping = null;
  pendingSubmission = null;
}

function isCurrentTurnEvent(data) {
  return lastRoomState?.status === 'in_progress'
    && data.player === lastRoomState.current_player
    && data.turn_started_at === lastRoomState.turn_started_at;
}

function updatePlayerWord(name) {
  const row = playerRows.get(name);
  if (!row) return;
  const feedback = playerFeedback.get(name);
  const recent = feedback && Date.now() < feedback.until;
  row.element.classList.toggle('accepted', Boolean(recent && feedback.kind === 'accepted'));
  row.element.classList.toggle('rejected', Boolean(recent && feedback.kind === 'rejected'));
  if (feedback) {
    row.word.textContent = feedback.word;
    row.result.textContent = feedback.kind === 'accepted' ? '✓ Accepted' : 'Not accepted';
    row.result.dataset.result = feedback.kind;
  } else {
    const typing = currentTyping?.player === name;
    row.word.textContent = typing ? currentTyping.word : '';
    row.result.textContent = typing ? (currentTyping.word ? 'Typing' : 'Waiting for word') : '';
    row.result.dataset.result = '';
  }
}

function showPlayerFeedback(data, kind) {
  const feedback = {kind, word: data.word, until: Date.now() + 1200};
  playerFeedback.set(data.player, feedback);
  clearTimeout(rowFeedbackTimers.get(data.player));
  updatePlayerWord(data.player);
  if (kind === 'rejected' && playerRows.has(data.player)) lightShake(playerRows.get(data.player).element);
  rowFeedbackTimers.set(data.player, setTimeout(() => {
    if (playerFeedback.get(data.player) === feedback) updatePlayerWord(data.player);
    rowFeedbackTimers.delete(data.player);
  }, 1200));
}

function sendTyping() {
  clearTimeout(typingTimer);
  typingTimer = null;
  if (!socket || !lastRoomState || !isMyTurn(lastRoomState)) return;
  socket.emit('word_typing', {
    game_id: gameId, word: el('word-input').value.slice(0, 64),
    turn_started_at: lastRoomState.turn_started_at,
  });
}

function renderPlayers(state) {
  playerRows.clear();
  el('players').replaceChildren();
  el('player-count').textContent = state.players.length;
  for (const name of state.players) {
    const li = document.createElement('li');
    const playing = state.status === 'in_progress' && name === state.current_player;
    const eliminated = state.lives && state.lives[name] === 0;
    li.className = `player${playing ? ' current' : ''}${eliminated ? ' eliminated' : ''}`;
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = Array.from(name)[0]?.toUpperCase() || '?';
    const info = document.createElement('div');
    info.className = 'player-info';
    const label = document.createElement('span');
    label.className = 'player-name';
    label.textContent = name;
    if (name === playerName) {
      const you = document.createElement('span');
      you.className = 'you-tag';
      you.textContent = 'you';
      label.appendChild(you);
    }
    const detail = document.createElement('span');
    detail.className = 'player-detail';
    if (state.status === 'waiting') {
      detail.textContent = 'Ready to play';
    } else if (eliminated) {
      detail.textContent = 'Eliminated';
    } else {
      const lives = state.lives[name] ?? 0;
      const hearts = document.createElement('span');
      hearts.className = 'player-lives';
      hearts.setAttribute('aria-label', `${lives} ${lives === 1 ? 'life' : 'lives'} remaining`);
      hearts.textContent = '♥'.repeat(lives) + '♡'.repeat(3 - lives);
      detail.appendChild(hearts);
      if (playing) detail.appendChild(document.createTextNode(` · Letters: ${state.prompt.toUpperCase()}`));
    }
    const word = document.createElement('span');
    word.className = 'player-word';
    const result = document.createElement('span');
    result.className = 'player-result';
    result.setAttribute('role', 'status');
    info.append(label, detail, word, result);
    li.append(avatar, info);
    el('players').appendChild(li);
    playerRows.set(name, {element: li, word, result});
    updatePlayerWord(name);
  }
}

function renderRoomState(state) {
  const inProgress = state.status === 'in_progress';
  const waiting = state.status === 'waiting';
  const newTurn = state.turn_started_at !== lastRoomState?.turn_started_at;
  const myTurn = isMyTurn(state);
  const wasMyTurn = lastRoomState && isMyTurn(lastRoomState);
  if (newTurn) {
    clearTimeout(typingTimer);
    typingTimer = null;
    pendingSubmission = null;
    clearTimeout(rowFeedbackTimers.get(state.current_player));
    rowFeedbackTimers.delete(state.current_player);
    playerFeedback.delete(state.current_player);
    if (myTurn || wasMyTurn) {
      el('word-error').textContent = '';
      el('word-input').value = '';
      el('word-input').classList.remove('rejected');
      el('word-input').removeAttribute('aria-invalid');
    }
    if (myTurn) clearLocalFeedback();
  }
  currentTyping = inProgress ? {player: state.current_player, word: state.current_word || ''} : null;
  lastRoomState = state;
  el('status').textContent = {waiting: 'In the lobby', in_progress: 'In play', finished: 'Finished'}[state.status] || state.status;
  el('status').dataset.status = state.status;
  renderPlayers(state);
  el('waiting-room').hidden = !waiting;
  el('start-btn').hidden = !waiting;
  el('start-btn').disabled = state.players.length < 2;
  el('waiting-message').textContent = state.players.length < 2
    ? 'Waiting for another player. Share the room ID to invite them.'
    : `${state.players.length} players joined. You can start the game.`;
  el('turn-info').hidden = !inProgress;
  if (inProgress) {
    if (myTurn) {
      el('prompt').textContent = state.prompt;
      el('prompt-help').textContent = 'Include these letters anywhere in your word.';
    }
    fuseTurn = {player: state.current_player, startedAt: state.turn_started_at};
  } else {
    fuseTurn = null;
  }
  renderFuse();
  el('word-input').disabled = !myTurn;
  el('word-form').querySelector('button').disabled = !myTurn || pendingSubmission !== null;
  el('turn-cue').textContent = myTurn ? 'Your turn' : 'Waiting for your turn';
  el('turn-cue').classList.toggle('your-turn', myTurn);
  el('word-input').placeholder = myTurn ? 'Enter a word' : 'Wait for your turn';
  if (myTurn && newTurn) el('word-input').focus();
}

function renderFuse() {
  const exploding = Date.now() < boomUntil;
  el('fuse-display').hidden = !exploding && fuseTurn === null;
  if (!exploding && fuseTurn === null) return;
  const name = exploding ? boomPlayer : fuseTurn.player;
  const label = exploding ? `${name} timed out.` : `Current player: ${name}`;
  // Only change the live announcement when the player changes, not every tick.
  if (el('fuse-label').textContent !== label) el('fuse-label').textContent = label;
  el('fuse-line').classList.toggle('boom', exploding);
  if (exploding) {
    el('fuse-line').textContent = 'BOOM!';
    return;
  }
  const elapsed = Math.max(0, Date.now() / 1000 - fuseTurn.startedAt);
  const burned = Math.floor(Math.min(elapsed / 10, 1) * 22);
  el('fuse-line').textContent = `${' '.repeat(burned)}*${'-'.repeat(24 - burned)}`;
}

setInterval(renderFuse, 100);

function updateJoinButton() {
  if (joining) {
    el('join-btn').textContent = 'Joining room…';
  } else {
    el('join-btn').textContent = el('game-id-input').value.trim() ? 'Join room ↗' : 'Create room ↗';
  }
}

async function joinGame() {
  if (joining) return;
  el('lobby-error').textContent = '';
  const name = el('name-input').value.trim();
  const roomInput = el('game-id-input').value.trim();
  if (!name) {
    el('lobby-error').textContent = 'Enter your name.';
    el('name-input').focus();
    return;
  }
  if (roomInput && (!/^[1-9]\d*$/.test(roomInput) || !Number.isSafeInteger(Number(roomInput)))) {
    el('lobby-error').textContent = 'Enter a valid room number, or leave it blank to create one.';
    return;
  }
  joining = true;
  el('join-btn').disabled = true;
  updateJoinButton();
  try {
    if (roomInput) {
      gameId = Number(roomInput);
    } else {
      const response = await fetch('/games', {method: 'POST'});
      if (!response.ok) throw new Error('Could not create room');
      gameId = (await response.json()).id;
    }
    const response = await fetch(`/games/${gameId}/join`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({name}),
    });
    const data = await response.json();
    if (!response.ok) {
      el('lobby-error').textContent = data.error || 'Could not join this room. Try again.';
      return;
    }
  } catch (error) {
    el('lobby-error').textContent = 'Could not reach the game. Please try again.';
    return;
  } finally {
    joining = false;
    el('join-btn').disabled = false;
    updateJoinButton();
  }

  resetWordFeedback();
  playerName = name;
  el('prompt').textContent = '—';
  el('prompt-help').textContent = 'Your prompt appears on your turn.';
  el('game-id-display').textContent = gameId;
  el('lobby').hidden = true;
  el('game').hidden = false;
  // A fresh room must not briefly show the roster from a previous game.
  renderRoomState({status: 'waiting', players: [], game_id: gameId});
  socket = io();
  socket.on('disconnect', () => {
    socket.disconnect();
    gameId = null;
    playerName = null;
    fuseTurn = null;
    boomUntil = 0;
    boomPlayer = null;
    lastRoomState = null;
    resetWordFeedback();
    renderFuse();
    el('game').hidden = true;
    el('lobby').hidden = false;
    el('game-over').hidden = true;
    el('log').replaceChildren();
    el('log-empty').hidden = false;
    el('lobby-error').textContent = 'You left the game. Join again to play.';
    el('name-input').focus();
  });
  socket.on('connect_error', () => {
    el('waiting-message').textContent = 'Connection interrupted. Reconnecting to your room…';
    logLine('Connection interrupted. Trying to reconnect.', 'timeout');
  });
  socket.on('room_update', renderRoomState);
  socket.on('game_started', renderRoomState);
  socket.on('turn_update', renderRoomState);
  socket.on('player_typing', (data) => {
    if (!isCurrentTurnEvent(data)) return;
    currentTyping = {player: data.player, word: data.word};
    if (playerFeedback.get(data.player)?.kind === 'rejected') playerFeedback.delete(data.player);
    updatePlayerWord(data.player);
  });
  socket.on('word_rejected', (data) => {
    if (isCurrentTurnEvent(data)) showPlayerFeedback(data, 'rejected');
  });
  socket.on('word_submitted', (data) => {
    if (!isCurrentTurnEvent(data)) return;
    showPlayerFeedback(data, 'accepted');
    if (data.player === playerName) {
      pendingSubmission = null;
      clearLocalFeedback();
      el('word-error').textContent = '';
      el('word-input').value = '';
      el('prompt-card').classList.add('accepted');
      el('prompt-feedback').hidden = false;
      localFeedbackTimer = setTimeout(clearLocalFeedback, 450);
    }
    logLine(`${data.player} played “${data.word}” (letters: ${data.prompt}).`);
  });
  socket.on('invalid_word', (data) => {
    if (data.player !== playerName || !isCurrentTurnEvent(data)) return;
    const submitted = pendingSubmission;
    pendingSubmission = null;
    clearLocalFeedback();
    el('word-input').classList.add('rejected');
    el('word-input').setAttribute('aria-invalid', 'true');
    lightShake(el('word-input'));
    el('word-form').querySelector('button').disabled = false;
    el('word-error').textContent = data.already_used
      ? `“${data.word}” has already been played. Try another word.`
      : !data.contains_prompt
        ? `Include “${data.prompt}” somewhere in your word.`
        : `“${data.word}” isn't in our dictionary. Try another word.`;
    el('word-input').focus();
    if (submitted && el('word-input').value === submitted.word) el('word-input').select();
  });
  socket.on('turn_timeout', (data) => {
    boomPlayer = data.player;
    boomUntil = Date.now() + 1000;
    renderFuse();
    logLine(data.eliminated
      ? `${data.player} timed out and was eliminated.`
      : `${data.player} timed out — ${data.lives_left} ${data.lives_left === 1 ? 'life' : 'lives'} left.`, 'timeout');
  });
  socket.on('game_over', (data) => {
    renderRoomState({...lastRoomState, status: 'finished', lives: data.lives});
    el('game-over').hidden = false;
    el('winner-text').textContent = data.winner ? `${data.winner} wins.` : 'Game over';
    logLine(data.winner ? `${data.winner} wins.` : 'The round is over.', 'win');
  });
  socket.on('error', (data) => {
    pendingSubmission = null;
    el('word-form').querySelector('button').disabled = !lastRoomState || !isMyTurn(lastRoomState);
    logLine(data.error, 'timeout');
  });
  socket.emit('join', {game_id: gameId, player_name: playerName});
}

el('join-form').addEventListener('submit', (event) => { event.preventDefault(); joinGame(); });
el('game-id-input').addEventListener('input', updateJoinButton);
el('leave-btn').addEventListener('click', () => socket?.disconnect());
el('start-btn').addEventListener('click', () => { socket.emit('start_game', {game_id: gameId}); });
el('word-input').addEventListener('input', () => {
  if (!lastRoomState || !isMyTurn(lastRoomState)) return;
  el('word-input').classList.remove('rejected');
  el('word-input').removeAttribute('aria-invalid');
  el('word-error').textContent = '';
  clearTimeout(typingTimer);
  const turn = lastRoomState.turn_started_at;
  typingTimer = setTimeout(() => {
    if (lastRoomState?.turn_started_at === turn) sendTyping();
  }, 60);
});
el('word-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const word = el('word-input').value.trim();
  if (!word || !lastRoomState || !isMyTurn(lastRoomState) || pendingSubmission) return;
  el('word-error').textContent = '';
  sendTyping();
  pendingSubmission = {word: el('word-input').value, turn: lastRoomState.turn_started_at};
  el('word-form').querySelector('button').disabled = true;
  socket.emit('submit_word', {
    game_id: gameId, player_name: playerName, word,
    turn_started_at: lastRoomState.turn_started_at,
  });
});
