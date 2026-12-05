import unittest
from unittest.mock import patch

from app import app, socketio, sockets
from app.game_state import rooms


class WordFeedbackTests(unittest.TestCase):
    def setUp(self):
        rooms.clear()
        sockets.connections.clear()
        patch('app.sockets.get_connection').start()
        patch('app.sockets._fetch_players', side_effect=lambda gid: ['Alice', 'Bob'] if gid == 1 else ['Eve', 'Dan']).start()
        patch('app.sockets.get_prompt_tiers', return_value=(('th',),)).start()
        patch('app.sockets.eventlet.spawn_after').start()
        self.clients = []
        self.alice = self.join('Alice', 1)
        self.bob = self.join('Bob', 1)
        self.eve = self.join('Eve', 2)
        self.alice.emit('start_game', {'game_id': 1})
        self.turn = rooms[1]['turn_started_at']
        self.drain()

    def tearDown(self):
        for client in self.clients:
            if client.is_connected():
                client.disconnect()
        patch.stopall()
        rooms.clear()
        sockets.connections.clear()

    def join(self, name, game_id):
        client = socketio.test_client(app)
        self.clients.append(client)
        client.emit('join', {'game_id': game_id, 'player_name': name})
        return client

    def drain(self):
        return [client.get_received() for client in self.clients]

    def typing(self, client=None, **overrides):
        payload = {'game_id': 1, 'word': 'thun', 'turn_started_at': self.turn}
        payload.update(overrides)
        (client or self.alice).emit('word_typing', payload)

    def submit(self, result, **overrides):
        payload = {'game_id': 1, 'player_name': 'Alice', 'word': 'thunder', 'turn_started_at': self.turn}
        payload.update(overrides)
        with patch('app.sockets.check_word', return_value=result):
            self.alice.emit('submit_word', payload)

    def test_live_typing_reaches_the_room_and_is_in_join_state(self):
        self.typing(player_name='Forged name')
        for client in [self.alice, self.bob]:
            event = client.get_received()[0]
            self.assertEqual(event['name'], 'player_typing')
            self.assertEqual(event['args'][0], {'player': 'Alice', 'word': 'thun', 'turn_started_at': self.turn})
        self.assertEqual(self.eve.get_received(), [])
        self.assertEqual(sockets._room_state(1)['current_word'], 'thun')
        new_tab = self.join('Bob', 1)
        state = next(e for e in new_tab.get_received() if e['name'] == 'room_update')['args'][0]
        self.assertEqual(state['current_word'], 'thun')

    def test_inactive_players_and_other_rooms_cannot_type_as_active_player(self):
        self.typing(self.bob, player_name='Alice')
        self.typing(self.eve)
        self.typing(game_id=2)
        self.assertEqual(rooms[1]['current_word'], '')
        self.assertTrue(all(not events for events in self.drain()))

    def test_stale_turns_and_non_text_are_ignored(self):
        self.typing(turn_started_at=self.turn - 1)
        self.typing(word={'not': 'text'})
        self.assertEqual(rooms[1]['current_word'], '')
        self.assertTrue(all(not events for events in self.drain()))

    def test_typing_is_bounded_and_can_be_cleared(self):
        self.typing(word='a' * 2000)
        self.assertEqual(rooms[1]['current_word'], 'a' * 64)
        self.typing(word='')
        self.assertEqual(rooms[1]['current_word'], '')

    def test_rejection_is_public_but_validation_details_are_private(self):
        result = {'valid': False, 'word': 'thunder', 'prompt': 'th', 'is_real_word': False, 'contains_prompt': True}
        self.submit(result)
        alice_events = self.alice.get_received()
        bob_events = self.bob.get_received()
        self.assertEqual([e['name'] for e in alice_events], ['invalid_word', 'word_rejected'])
        self.assertEqual([e['name'] for e in bob_events], ['word_rejected'])
        self.assertEqual(bob_events[0]['args'][0], {'player': 'Alice', 'word': 'thunder', 'turn_started_at': self.turn})
        self.assertEqual(alice_events[0]['args'][0]['player'], 'Alice')
        self.assertEqual(alice_events[0]['args'][0]['turn_started_at'], self.turn)
        self.assertEqual(self.eve.get_received(), [])
        self.assertEqual(rooms[1]['turn_index'], 0)
        self.assertEqual(rooms[1]['lives']['Alice'], 3)

    def test_acceptance_carries_word_and_turn_then_resets_typing(self):
        self.typing()
        self.drain()
        self.submit({'valid': True, 'word': 'thunder'})
        for client in [self.alice, self.bob]:
            events = client.get_received()
            self.assertEqual([e['name'] for e in events], ['word_submitted', 'turn_update'])
            self.assertEqual(events[0]['args'][0], {'player': 'Alice', 'word': 'thunder', 'prompt': 'th', 'turn_started_at': self.turn})
            self.assertEqual(events[1]['args'][0]['current_word'], '')
            self.assertEqual(events[1]['args'][0]['current_player'], 'Bob')
        self.assertEqual(self.eve.get_received(), [])
        self.assertIn('thunder', rooms[1]['used_words'])

    def test_reused_word_is_rejected_for_everyone(self):
        rooms[1]['used_words'].add('thunder')
        self.submit({'valid': True, 'word': 'thunder'})
        events = self.alice.get_received()
        self.assertTrue(events[0]['args'][0]['already_used'])
        self.assertEqual([e['name'] for e in self.bob.get_received()], ['word_rejected'])
        self.assertEqual(rooms[1]['turn_index'], 0)

    def test_stale_submission_cannot_receive_an_acceptance(self):
        with patch('app.sockets.check_word') as check:
            self.alice.emit('submit_word', {'game_id': 1, 'player_name': 'Alice', 'word': 'thunder', 'turn_started_at': self.turn - 1})
        check.assert_not_called()
        self.assertEqual(self.bob.get_received(), [])
        self.assertNotIn('thunder', rooms[1]['used_words'])

    def test_timeout_during_validation_discards_the_old_result(self):
        def delayed_result(word, prompt):
            sockets._handle_timeout(1)
            return {'valid': True, 'word': word}
        with patch('app.sockets.check_word', side_effect=delayed_result):
            self.alice.emit('submit_word', {'game_id': 1, 'player_name': 'Alice', 'word': 'thunder', 'turn_started_at': self.turn})
        self.assertNotIn('thunder', rooms[1]['used_words'])
        self.assertEqual(rooms[1]['lives']['Alice'], 2)
        self.assertEqual([e['name'] for e in self.bob.get_received()], ['turn_timeout', 'turn_update'])

    def test_timeout_clears_typing_and_rejects_the_old_typing_event(self):
        self.typing()
        sockets._handle_timeout(1)
        self.drain()
        self.typing()
        self.assertEqual(rooms[1]['current_word'], '')
        self.assertTrue(all(not events for events in self.drain()))


if __name__ == '__main__':
    unittest.main()
