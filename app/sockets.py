import random
import time

import eventlet
from flask import request
from flask_socketio import join_room, leave_room, emit

from app import socketio
from app.db import get_connection
from app.game_state import (
    MIN_TURN_SECONDS,
    MAX_TURN_SECONDS,
    advance_turn,
    cancel_timer,
    current_player,
    end_game,
    get_room,
    is_word_used,
    mark_word_used,
    record_timeout,
    reset_difficulty_progress,
    start_game,
    sync_players,
    rooms,
)
from app.prompt_difficulty import get_prompt_tiers
from app.word_validation import check_word
from app.room_cleanup import serialize_membership

# A player can have multiple tabs open; only their last socket counts as leaving.
connections = {}


def _leave(sid):
    membership = connections.pop(sid, None)
    if membership is None:
        return
    game_id, player_name = membership
    leave_room(str(game_id), sid=sid)
    if membership in connections.values():
        return

    occupied = any(gid == game_id for gid, _ in connections.values())
    with get_connection() as conn:
        with conn.cursor() as cur:
            if occupied:
                cur.execute('DELETE FROM players WHERE game_id = %s AND name = %s',
                            (game_id, player_name))
            else:
                cur.execute('DELETE FROM games WHERE id = %s', (game_id,))

    room = get_room(game_id)
    if room is None:
        return
    if not occupied:
        cancel_timer(game_id)
        rooms.pop(game_id, None)
        return

    room['players'] = [p for p in room['players'] if p != player_name]
    if room['status'] == 'in_progress' and player_name in room['alive']:
        active = current_player(game_id)
        index = room['alive'].index(player_name)
        room['alive'].pop(index)
        room['lives'][player_name] = 0
        reset_difficulty_progress(game_id)
        if len(room['alive']) <= 1:
            _finish_game(game_id, room['alive'][0] if room['alive'] else None)
        else:
            if index < room['turn_index']:
                room['turn_index'] -= 1
            room['turn_index'] %= len(room['alive'])
            if active == player_name:
                cancel_timer(game_id)
                _schedule_turn(game_id)
    socketio.emit('room_update', _room_state(game_id), room=str(game_id))


@socketio.on('disconnect')
@serialize_membership
def handle_disconnect(reason=None):
    _leave(request.sid)


@socketio.on('leave')
@serialize_membership
def handle_leave(data=None):
    _leave(request.sid)


def _fetch_players(game_id):
    with get_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM games WHERE id = %s", (game_id,))
            if cur.fetchone() is None:
                return None
            cur.execute(
                "SELECT name FROM players WHERE game_id = %s ORDER BY joined_at", (game_id,)
            )
            return [row[0] for row in cur.fetchall()]


def _room_state(game_id):
    room = get_room(game_id)
    state = {'game_id': game_id, 'players': room['players'], 'status': room['status']}
    if room['status'] == 'in_progress':
        state['current_player'] = current_player(game_id)
        state['deadline'] = room['deadline']
        state['turn_started_at'] = room['turn_started_at']
        state['prompt'] = room['prompt']
        state['current_word'] = room['current_word']
        state['alive'] = room['alive']
        state['lives'] = room['lives']
    return state


def _start_timer(game_id):
    room = get_room(game_id)
    turn_seconds = random.randint(MIN_TURN_SECONDS, MAX_TURN_SECONDS)
    room['current_word'] = ''
    room['turn_started_at'] = time.time()
    room['deadline'] = room['turn_started_at'] + turn_seconds
    room['timer'] = eventlet.spawn_after(turn_seconds, _handle_timeout, game_id)


def _schedule_turn(game_id):
    _start_timer(game_id)
    socketio.emit('turn_update', _room_state(game_id), room=str(game_id))


def _finish_game(game_id, winner):
    room = get_room(game_id)
    cancel_timer(game_id)
    end_game(game_id)
    with get_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("UPDATE games SET status = 'finished' WHERE id = %s", (game_id,))
    socketio.emit(
        'game_over', {'winner': winner, 'lives': room['lives']}, room=str(game_id)
    )


def _handle_timeout(game_id):
    room = get_room(game_id)
    if room is None or room['status'] != 'in_progress':
        return

    timed_out_player = current_player(game_id)
    eliminated, winner = record_timeout(game_id)
    socketio.emit(
        'turn_timeout',
        {
            'player': timed_out_player,
            'eliminated': eliminated,
            'lives_left': room['lives'][timed_out_player],
        },
        room=str(game_id),
    )

    if winner is not None:
        _finish_game(game_id, winner)
        return

    _schedule_turn(game_id)


@socketio.on('join')
@serialize_membership
def handle_join(data):
    game_id = int(data['game_id'])
    player_name = data['player_name']

    players = _fetch_players(game_id)
    if players is None:
        emit('error', {'error': 'game not found'})
        return
    if player_name not in players:
        emit('error', {'error': 'join the game via POST /games/<id>/join before connecting'})
        return

    if request.sid in connections and connections[request.sid] != (game_id, player_name):
        _leave(request.sid)
    connections[request.sid] = (game_id, player_name)
    join_room(str(game_id))
    sync_players(game_id, players)
    emit('room_update', _room_state(game_id), room=str(game_id))


@socketio.on('start_game')
def handle_start_game(data):
    game_id = data['game_id']
    if connections.get(request.sid, (None, None))[0] != game_id:
        emit('error', {'error': 'join the room before starting it'})
        return
    room = get_room(game_id)
    if room is None:
        emit('error', {'error': 'join the room before starting it'})
        return
    if room['status'] != 'waiting':
        emit('error', {'error': f"game is already {room['status']}"})
        return
    if len(room['players']) < 2:
        emit('error', {'error': 'need at least 2 players to start'})
        return

    try:
        prompt_tiers = get_prompt_tiers()
    except ValueError as error:
        emit('error', {'error': str(error)})
        return

    with get_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("UPDATE games SET status = 'in_progress' WHERE id = %s", (game_id,))

    start_game(game_id, prompt_tiers)
    _start_timer(game_id)
    emit('game_started', _room_state(game_id), room=str(game_id))


@socketio.on('word_typing')
def handle_word_typing(data):
    membership = connections.get(request.sid)
    if membership is None or membership[0] != data.get('game_id'):
        return
    game_id, player_name = membership
    room = get_room(game_id)
    if (room is None or room['status'] != 'in_progress'
            or current_player(game_id) != player_name
            or data.get('turn_started_at') != room['turn_started_at']):
        return
    word = data.get('word', '')
    if not isinstance(word, str):
        return
    room['current_word'] = word[:64]
    emit('player_typing', {
        'player': player_name,
        'word': room['current_word'],
        'turn_started_at': room['turn_started_at'],
    }, room=str(game_id))


@socketio.on('submit_word')
def handle_submit_word(data):
    game_id = data['game_id']
    player_name = data.get('player_name')
    word = data.get('word', '')
    if connections.get(request.sid) != (game_id, player_name):
        emit('error', {'error': 'join the room before submitting a word'})
        return

    room = get_room(game_id)
    if room is None or room['status'] != 'in_progress':
        emit('error', {'error': 'game is not in progress'})
        return
    if player_name != current_player(game_id):
        emit('error', {'error': 'not your turn'})
        return

    turn_started_at = room['turn_started_at']
    if data.get('turn_started_at', turn_started_at) != turn_started_at:
        emit('error', {'error': 'this turn has ended'})
        return
    if not isinstance(word, str):
        emit('error', {'error': 'word must be text'})
        return
    result = check_word(word, room['prompt'])
    # Dictionary lookups can yield to a timeout; never apply an old turn's result.
    if (get_room(game_id) is not room or room['status'] != 'in_progress'
            or room['turn_started_at'] != turn_started_at
            or current_player(game_id) != player_name):
        emit('error', {'error': 'this turn has ended'})
        return
    if result['valid'] and is_word_used(game_id, result['word']):
        result['valid'] = False
        result['already_used'] = True
    if not result['valid']:
        rejected_word = result.get('word', word.lower().strip())
        emit('invalid_word', {
            **result, 'player': player_name, 'word': rejected_word,
            'turn_started_at': turn_started_at,
        })
        emit('word_rejected', {
            'player': player_name, 'word': rejected_word,
            'turn_started_at': turn_started_at,
        }, room=str(game_id))
        return

    mark_word_used(game_id, result['word'])
    cancel_timer(game_id)
    emit(
        'word_submitted',
        {'player': player_name, 'word': result['word'], 'prompt': room['prompt'],
         'turn_started_at': turn_started_at},
        room=str(game_id),
    )
    advance_turn(game_id)
    _schedule_turn(game_id)
