const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = process.argv[2] || __dirname;
const html = fs.readFileSync(path.join(root, 'app/templates/index.html'), 'utf8');
const source = fs.readFileSync(path.join(root, 'app/static/app.js'), 'utf8');

class Element {
  constructor() {
    this.children = []; this.value = ''; this.hidden = false; this.disabled = false;
    this.dataset = {}; this.events = {}; this.attributes = {}; this._text = '';
    this.className = ''; this.shakes = [];
    this.classList = {
      contains: name => this.className.split(' ').includes(name),
      add: name => { if (!this.classList.contains(name)) this.className += ' ' + name; },
      remove: name => { this.className = this.className.split(' ').filter(c => c !== name).join(' '); },
      toggle: (name, add) => { this.classList[add ? 'add' : 'remove'](name); },
    };
  }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.children.push(child); return child; }
  prepend(child) { this.children.unshift(child); }
  replaceChildren(...children) { this._text = ''; this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, callback) { this.events[name] = callback; }
  querySelector() { return this.button; }
  focus() { this.focused = true; }
  select() { this.selected = true; }
  animate(frames, options) { this.shakes.push({frames, options}); }
}

async function client(name) {
  const elements = new Map();
  for (const [, id] of html.matchAll(/id="([^"]+)"/g)) elements.set(id, new Element());
  elements.get('word-form').button = new Element();
  elements.get('prompt').textContent = '—';
  elements.get('prompt-feedback').hidden = true;
  const handlers = {};
  const emissions = [];
  const timers = new Map();
  let now = 1000000;
  let timerId = 0;
  const context = vm.createContext({
    document: {
      getElementById: id => { assert(elements.has(id), `Missing element ${id}`); return elements.get(id); },
      createElement: () => new Element(), createTextNode: text => ({textContent: text}),
    },
    Date: {now: () => now},
    setInterval() {},
    setTimeout(fn, delay) { timers.set(++timerId, {fn, at: now + delay}); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    fetch: async () => ({ok: true, json: async () => ({id: 1})}),
    io: () => ({on: (event, fn) => {handlers[event] = fn;}, emit: (...args) => emissions.push(args), disconnect(){}}),
  });
  vm.runInContext(source + '\nglobalThis.api = {renderRoomState, playerFeedback, playerRows, renderFuse};', context);
  elements.get('name-input').value = name;
  await vm.runInContext('joinGame()', context);
  emissions.length = 0;
  return {
    elements, handlers, emissions, api: context.api,
    state: data => context.api.renderRoomState(data),
    tick(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timers.has(id) && timer.at <= now) { timers.delete(id); timer.fn(); }
      }
    },
  };
}

(async () => {
  const alice = await client('Alice');
  const bob = await client('Bob');
  const cara = await client('Cara');
  const clients = [alice, bob, cara];
  const active = {status:'in_progress', game_id:1, players:['Alice','Bob','Cara'], alive:['Alice','Bob','Cara'], lives:{Alice:3,Bob:3,Cara:3}, current_player:'Alice', prompt:'th', turn_started_at:1000, deadline:1012, current_word:''};
  const broadcast = (event, data) => clients.forEach(c => c.handlers[event](data));
  clients.forEach(c => c.state(active));
  assert.equal(alice.elements.get('prompt').textContent, 'th');
  assert.equal(bob.elements.get('prompt').textContent, '—');
  assert.equal(cara.elements.get('prompt').textContent, '—');

  alice.elements.get('word-input').value = 'thun';
  alice.elements.get('word-input').events.input();
  alice.tick(60);
  assert.equal(alice.emissions.at(-1)[0], 'word_typing');
  assert.equal(alice.emissions.at(-1)[1].word, 'thun');
  broadcast('player_typing', {player:'Alice',word:'thun',turn_started_at:1000});
  clients.forEach(c => assert.equal(c.api.playerRows.get('Alice').word.textContent, 'thun'));

  alice.elements.get('word-form').events.submit({preventDefault(){}});
  assert.equal(alice.elements.get('word-input').value, 'thun');
  assert.equal(alice.emissions.at(-1)[0], 'submit_word');
  const count = alice.emissions.length;
  alice.elements.get('word-form').events.submit({preventDefault(){}});
  assert.equal(alice.emissions.length, count);
  const rejected = {player:'Alice',word:'thun',turn_started_at:1000,contains_prompt:true,is_real_word:false};
  alice.handlers.invalid_word(rejected);
  broadcast('word_rejected', rejected);
  assert(alice.elements.get('word-input').classList.contains('rejected'));
  assert.equal(alice.elements.get('word-input').selected, true);
  assert.equal(alice.elements.get('word-input').shakes[0].options.duration, 220);
  clients.forEach(c => {
    const row = c.api.playerRows.get('Alice');
    assert(row.element.classList.contains('rejected'));
    assert.equal(row.result.textContent, 'Not accepted');
    assert.equal(row.element.shakes.length, 1);
  });
  assert.equal(bob.elements.get('word-input').shakes.length, 0);
  assert.equal(bob.elements.get('word-error').textContent, '');
  assert.equal(cara.elements.get('prompt-feedback').hidden, true);

  alice.elements.get('word-input').value = 'thunder';
  alice.elements.get('word-input').events.input();
  broadcast('player_typing', {player:'Alice',word:'thunder',turn_started_at:1000});
  assert(!alice.elements.get('word-input').classList.contains('rejected'));
  alice.elements.get('word-form').events.submit({preventDefault(){}});
  broadcast('word_submitted', {player:'Alice',word:'thunder',prompt:'th',turn_started_at:1000});
  assert.equal(alice.elements.get('prompt-feedback').hidden, false);
  assert(alice.elements.get('prompt-card').classList.contains('accepted'));
  for (const c of [bob,cara]) {
    assert.equal(c.elements.get('prompt-feedback').hidden, true);
    assert(!c.elements.get('prompt-card').classList.contains('accepted'));
  }
  clients.forEach(c => {
    const row = c.api.playerRows.get('Alice');
    assert(row.element.classList.contains('accepted'));
    assert.equal(row.word.textContent, 'thunder');
    assert.equal(row.result.textContent, '✓ Accepted');
  });
  const next = {...active,current_player:'Bob',prompt:'er',turn_started_at:1020,deadline:1036};
  broadcast('turn_update', next);
  assert.equal(alice.elements.get('prompt').textContent, 'th');
  assert.equal(bob.elements.get('prompt').textContent, 'er');
  assert.equal(cara.elements.get('prompt').textContent, '—');
  assert.equal(alice.elements.get('prompt-feedback').hidden, false);
  assert(alice.api.playerRows.get('Alice').element.classList.contains('accepted'));
  clients.forEach(c => c.tick(500));
  assert.equal(alice.elements.get('prompt-feedback').hidden, true);
  clients.forEach(c => c.tick(800));
  clients.forEach(c => {
    assert(!c.api.playerRows.get('Alice').element.classList.contains('accepted'));
    assert.equal(c.api.playerRows.get('Alice').word.textContent, 'thunder');
  });

  broadcast('player_typing', {player:'Alice',word:'stale',turn_started_at:1000});
  broadcast('word_rejected', rejected);
  assert.equal(bob.api.playerRows.get('Alice').word.textContent, 'thunder');
  assert.equal(bob.elements.get('prompt').textContent, 'er');
  const unsafe = '<img src=x onerror=alert(1)>';
  broadcast('player_typing', {player:'Bob',word:unsafe,turn_started_at:1020});
  assert.equal(cara.api.playerRows.get('Bob').word.textContent, unsafe);
  broadcast('word_submitted', {player:'Bob',word:'other',prompt:'er',turn_started_at:1020});
  assert.equal(bob.elements.get('prompt-feedback').hidden, false);
  assert.equal(alice.elements.get('prompt-feedback').hidden, true);
  assert.equal(cara.elements.get('prompt-feedback').hidden, true);
  broadcast('turn_update', {...next,current_player:'Cara',prompt:'at',turn_started_at:1040});
  assert.equal(alice.elements.get('prompt').textContent, 'th');
  assert.equal(bob.elements.get('prompt').textContent, 'er');
  assert.equal(cara.elements.get('prompt').textContent, 'at');
  clients.forEach(c => c.handlers.disconnect());
  clients.forEach(c => {
    assert.equal(c.api.playerFeedback.size, 0);
    assert.equal(c.elements.get('prompt-feedback').hidden, true);
  });
  console.log('PASS: three-client live typing, rejection and acceptance rows, local-only prompt feedback, personal prompt isolation, light shakes, stale-event filtering, preserved input, and disconnect cleanup.');
})().catch(error => { console.error(error); process.exitCode = 1; });
