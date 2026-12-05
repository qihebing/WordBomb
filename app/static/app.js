let gameId = null;
let playerName = null;
let socket = null;
let fuseTurn = null;
let boomUntil = 0;
let boomPlayer = null;
let lastRoomState = null;
let joining = false;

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

function renderPlayers(state) {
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
      const lives = state.lives[name];
      const hearts = document.createElement('span');
      hearts.className = 'player-lives';
      hearts.setAttribute('aria-label', `${lives} ${lives === 1 ? 'life' : 'lives'} remaining`);
      hearts.textContent = '♥'.repeat(lives) + '♡'.repeat(3 - lives);
      detail.appendChild(hearts);
      if (playing) detail.appendChild(document.createTextNode(' · Playing'));
    }
    info.append(label, detail);
    li.append(avatar, info);
    el('players').appendChild(li);
  }
}

function renderRoomState(state) {
  const inProgress = state.status === 'in_progress';
  const waiting = state.status === 'waiting';
  const newTurn = state.deadline !== lastRoomState?.deadline;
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
    el('prompt').textContent = state.prompt;
    fuseTurn = {player: state.current_player, startedAt: state.turn_started_at};
    if (newTurn) {
      el('word-error').textContent = '';
      el('word-input').value = '';
    }
  } else {
    fuseTurn = null;
  }
  renderFuse();
  const myTurn = isMyTurn(state);
  el('word-input').disabled = !myTurn;
  el('word-form').querySelector('button').disabled = !myTurn;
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

  playerName = name;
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
  socket.on('word_submitted', (data) => {
    logLine(`${data.player} played “${data.word}” (letters: ${data.prompt}).`);
  });
  socket.on('invalid_word', (data) => {
    el('word-error').textContent = data.already_used
      ? `“${data.word}” has already been played. Try another word.`
      : !data.contains_prompt
        ? `Include “${data.prompt}” somewhere in your word.`
        : `“${data.word}” isn't in our dictionary. Try another word.`;
    el('word-input').focus();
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
  socket.on('error', (data) => { logLine(data.error, 'timeout'); });
  socket.emit('join', {game_id: gameId, player_name: playerName});
}

el('join-form').addEventListener('submit', (event) => { event.preventDefault(); joinGame(); });
el('game-id-input').addEventListener('input', updateJoinButton);
el('leave-btn').addEventListener('click', () => socket?.disconnect());
el('start-btn').addEventListener('click', () => { socket.emit('start_game', {game_id: gameId}); });
el('word-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const word = el('word-input').value.trim();
  if (!word || !lastRoomState || !isMyTurn(lastRoomState)) return;
  el('word-error').textContent = '';
  socket.emit('submit_word', {game_id: gameId, player_name: playerName, word});
  el('word-input').value = '';
});
