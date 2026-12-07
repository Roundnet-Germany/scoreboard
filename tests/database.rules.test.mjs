import { test, before, after, describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { ref, get, set, update, remove, serverTimestamp, query, orderByChild, equalTo } from 'firebase/database';

// Runs against the local emulator: npm run test:rules (requires Java)
const RULES = readFileSync(new URL('../database.rules.json', import.meta.url), 'utf8');

const UID = {
  france: 'uid-france',
  germany2: 'uid-germany-2',
  belgium2: 'uid-belgium-2',
  admin: 'uid-admin',
  orphan: 'uid-account-without-org',
  stranger: 'uid-self-registered-nobody',
  newbie: 'uid-sign-up',
  newbie2: 'uid-sign-up-2',
  colleague: 'uid-colleague-of-sign-up',
};

// Small excerpt in the format produced by scripts/migrate-to-orgs.mjs
const SEED = {
  orgs: {
    // France has enough channels that Firebase stores them as a sparse array
    roundnetfrance: { name: 'Roundnet France', channels: { 6: 1, 7: 2, 8: 3, 9: 4, 10: 5, 11: 6, 12: 7, 13: 8, 14: 9, 15: 10, 16: 11, 23: 12 } },
    roundnetgermany: { name: 'Roundnet Germany', channels: { 1: 1, 20: 6 } },
    roundnetbelgium: { name: 'Roundnet Belgium', channels: { 18: 1 } },
  },
  accounts: {
    [UID.france]: { org: 'roundnetfrance', role: 'operator' },
    [UID.germany2]: { org: 'roundnetgermany', role: 'operator' },
    [UID.belgium2]: { org: 'roundnetbelgium', role: 'operator' },
    [UID.admin]: { org: 'roundnetgermany', role: 'admin' },
    [UID.orphan]: { role: 'operator' },
  },
  users: { legacy: { account_mail: 'legacy@example.test', channels: '1' } },
  bridgeConfig: { fwango: { eventName: '' } },
  'match-1': { phase: 'Squad Final', timer: { type: 'timeout', started_at: 1 } },
  'match-6': { phase: '' },
  'match-11': { phase: '', timer: { type: 'break', started_at: 1 } },
  'match-18': { phase: '' },
  'match-20': { phase: '' },
  'match-23': { phase: '' },
  'match-40': { phase: '' },
  // 500 is live on a France court, 501 on a Germany court
  live_games: {
    500: { channel: 6, main_game_id: 499, org: 'roundnetfrance', court: 1, since: 1 },
    501: { channel: 1, org: 'roundnetgermany', court: 1, since: 1 },
  },
};

let env;
const db = (who) => (who ? env.authenticatedContext(UID[who]) : env.unauthenticatedContext()).database();

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-scoreboard',
    database: { host: '127.0.0.1', port: 9000, rules: RULES },
  });
});
after(async () => env?.cleanup());

const reseed = () => env.withSecurityRulesDisabled((ctx) => set(ref(ctx.database()), SEED));

describe('read', () => {
  before(reseed);
  test('anyone reads matches, orgs, bridgeConfig', async () => {
    for (const p of ['match-1', 'match-40', 'orgs', 'orgs/roundnetfrance/channels/23', 'bridgeConfig', 'live_games', 'live_games/500'])
      await assertSucceeds(get(ref(db(null), p)));
  });
  test('nobody reads root, old users or accounts anonymously', async () => {
    for (const p of ['/', 'users', 'accounts', `accounts/${UID.france}`])
      await assertFails(get(ref(db(null), p)));
  });
  test('account reads its own entry, not others or the list', async () => {
    await assertSucceeds(get(ref(db('france'), `accounts/${UID.france}`)));
    await assertFails(get(ref(db('france'), `accounts/${UID.admin}`)));
    await assertFails(get(ref(db('france'), 'accounts')));
    await assertFails(get(ref(db('france'), 'users')));
    await assertFails(get(ref(db('stranger'), 'accounts')));
  });
  test('admin reads the full account list', async () => {
    await assertSucceeds(get(ref(db('admin'), 'accounts')));
    await assertSucceeds(get(ref(db('admin'), `accounts/${UID.france}`)));
  });
  test('loadAccount() reads in the app succeed', async () => {
    const d = db('france');
    const [acc, orgs] = await Promise.all([get(ref(d, `accounts/${UID.france}`)), get(ref(d, 'orgs'))]);
    if (acc.val().org !== 'roundnetfrance' || acc.val().role !== 'operator' || orgs.val().roundnetfrance.channels[23] !== 12)
      throw new Error('unexpected account data');
  });
});

describe('write matches', () => {
  before(reseed);
  test('anonymous cannot write any match', async () => {
    await assertFails(set(ref(db(null), 'match-1/score/set_1/team_a_score'), 5));
    await assertFails(set(ref(db(null), 'match-99'), { x: 1 }));
  });
  test('operator writes own channels (first and last)', async () => {
    await assertSucceeds(set(ref(db('france'), 'match-6/score/set_1/team_a_score'), 5));
    await assertSucceeds(set(ref(db('france'), 'match-23/phase'), 'Final'));
  });
  test('second account of an org can write too', async () => {
    await assertSucceeds(set(ref(db('germany2'), 'match-20/phase'), 'x'));
    await assertSucceeds(set(ref(db('belgium2'), 'match-18/phase'), 'x'));
  });
  test('operator cannot write other orgs / unowned / new channels', async () => {
    await assertFails(set(ref(db('france'), 'match-1/phase'), 'hacked'));
    await assertFails(set(ref(db('france'), 'match-40/phase'), 'x'));
    await assertFails(set(ref(db('france'), 'match-99'), { x: 1 }));
    await assertFails(set(ref(db('germany2'), 'match-6/phase'), 'x'));
  });
  test('signed-in account without org or without entry cannot write', async () => {
    for (const who of ['orphan', 'stranger']) {
      await assertFails(set(ref(db(who), 'match-1/phase'), 'x'));
      await assertFails(set(ref(db(who), 'match-40/phase'), 'x'));
    }
  });
  test('admin writes any match, incl. unowned and new', async () => {
    await assertSucceeds(set(ref(db('admin'), 'match-6/phase'), 'x'));
    await assertSucceeds(set(ref(db('admin'), 'match-40/phase'), 'x'));
    await assertSucceeds(set(ref(db('admin'), 'match-99/phase'), 'x'));
  });
  test('app-style multi-path update at root: own channel ok, mixed with foreign channel fails', async () => {
    await assertSucceeds(update(ref(db('france')), {
      '/match-6/event_history': [{ type: 'reset' }], '/match-6/score/set_1/team_b_score': 3 }));
    await assertFails(update(ref(db('france')), {
      '/match-6/phase': 'a', '/match-1/phase': 'b' }));
  });
  test('timer: remove() on own channel ok, foreign channel fails', async () => {
    await assertSucceeds(remove(ref(db('france'), 'match-11/timer')));
    await assertFails(remove(ref(db('france'), 'match-1/timer')));
  });
});

describe('match shape', () => {
  before(reseed);
  const d = () => db('france');
  test('scores: numbers 0..999 or short numeric strings, starting server/receiver free', async () => {
    await assertSucceeds(set(ref(d(), 'match-6/score/set_2/team_a_score'), 21));
    await assertSucceeds(set(ref(d(), 'match-6/score/set_2/team_b_score'), '7'));
    await assertSucceeds(set(ref(d(), 'match-6/score/set_2/starting_server'), 'a'));
    await assertFails(set(ref(d(), 'match-6/score/set_2/team_a_score'), -1));
    await assertFails(set(ref(d(), 'match-6/score/set_2/team_a_score'), 'abc'));
    await assertFails(set(ref(d(), 'match-6/score/set_2/team_a_score'), { x: 1 }));
  });
  test('active_set 1..7, updated_at a number', async () => {
    await assertSucceeds(set(ref(d(), 'match-6/active_set'), 3));
    await assertSucceeds(set(ref(d(), 'match-6/active_set'), '2'));
    await assertFails(set(ref(d(), 'match-6/active_set'), 0));
    await assertFails(set(ref(d(), 'match-6/active_set'), 'x'));
    await assertFails(set(ref(d(), 'match-6/updated_at'), 'yesterday'));
  });
  test('timer and playerzone link are typed', async () => {
    await assertSucceeds(set(ref(d(), 'match-6/timer'), { type: 'timeout', started_at: serverTimestamp() }));
    await assertFails(set(ref(d(), 'match-6/timer'), { type: 'timeout', started_at: 'now' }));
    await assertSucceeds(set(ref(d(), 'match-6/playerzone'), { game_id: 1, main_game_id: 2, event_id: 3 }));
    await assertFails(set(ref(d(), 'match-6/playerzone'), { game_id: '1' }));
    await assertFails(set(ref(d(), 'match-6/playerzone'), { game_id: 1, extra: 'x' }));
  });
  test('no strings over 2000 characters, at any depth', async () => {
    const long = 'x'.repeat(2001);
    await assertSucceeds(set(ref(d(), 'match-6/teams_info/team_a/player_1_image'), 'x'.repeat(2000)));
    for (const p of ['match-6/phase', 'match-6/teams_info/team_a/name', 'match-6/teams_info/team_a/logos/0', 'match-6/event_history/0/type', 'match-6/score/set_1/starting_server'])
      await assertFails(set(ref(d(), p), long));
  });
  test('deleting is always allowed', async () => {
    await assertSucceeds(update(ref(d()), { '/match-6/score': null, '/match-6/timer': null, '/match-6/playerzone': null }));
  });
});

describe('write config nodes', () => {
  before(reseed);
  test('operators cannot change mappings, orgs or roles', async () => {
    const d = db('france');
    await assertFails(set(ref(d, 'orgs/roundnetfrance/channels/1'), 13));
    await assertFails(set(ref(d, 'orgs/roundnetgermany/name'), 'x'));
    await assertFails(set(ref(d, `accounts/${UID.france}/org`), 'roundnetgermany'));
    await assertFails(set(ref(d, `accounts/${UID.france}/role`), 'admin'));
    await assertFails(set(ref(d, 'users/x'), { channels: '1' }));
    await assertFails(set(ref(d, 'bridgeConfig/x'), 1));
    await assertFails(set(ref(d, 'somethingNew'), 1));
    await assertFails(set(ref(d, '/'), null));
  });
  test('stranger cannot create an account entry or promote itself', async () => {
    const d = db('stranger');
    await assertFails(set(ref(d, `accounts/${UID.stranger}`), { org: 'roundnetgermany', role: 'admin' }));
    await assertFails(set(ref(d, `accounts/${UID.stranger}/role`), 'admin'));
  });
  test('admin can write bridgeConfig, not org names, accounts or unclaimed channels', async () => {
    await assertSucceeds(set(ref(db('admin'), 'bridgeConfig/fwango/eventName'), 'x'));
    await assertFails(set(ref(db('admin'), 'orgs/roundnetfrance/channels/1'), 13));
    await assertFails(set(ref(db('admin'), `accounts/${UID.france}/role`), 'admin'));
  });
});

describe('write live_games (Playerzone live view)', () => {
  before(reseed);
  const entry = (channel, extra = {}) => ({ channel, org: 'roundnetfrance', court: 1, since: serverTimestamp(), ...extra });

  test('anonymous and accounts without org cannot write', async () => {
    await assertFails(set(ref(db(null), 'live_games/600'), entry(6)));
    await assertFails(remove(ref(db(null), 'live_games/500')));
    for (const who of ['orphan', 'stranger']) {
      await assertFails(set(ref(db(who), 'live_games/600'), entry(6)));
      await assertFails(remove(ref(db(who), 'live_games/500')));
    }
  });
  test('operator sets and removes entries on its own channels', async () => {
    await assertSucceeds(set(ref(db('france'), 'live_games/600'), entry(6, { main_game_id: 599 })));
    await assertSucceeds(set(ref(db('france'), 'live_games/600'), entry(23)));
    await assertSucceeds(remove(ref(db('france'), 'live_games/600')));
    await assertSucceeds(set(ref(db('germany2'), 'live_games/601'), entry(20, { org: 'roundnetgermany' })));
  });
  test('operator cannot write entries for foreign channels', async () => {
    await assertFails(set(ref(db('france'), 'live_games/602'), entry(1)));
    await assertFails(set(ref(db('france'), 'live_games/602'), entry(40)));
    await assertFails(remove(ref(db('france'), 'live_games/501')));
    await assertFails(set(ref(db('france'), 'live_games/501/court'), 2));
  });
  test("operator cannot bend a foreign entry onto its channel, or its own onto a foreign one", async () => {
    await assertFails(set(ref(db('france'), 'live_games/501'), entry(6)));
    await assertFails(set(ref(db('france'), 'live_games/501/channel'), 6));
    await assertFails(set(ref(db('germany2'), 'live_games/500'), entry(1)));
    await assertFails(set(ref(db('france'), 'live_games/500/channel'), 1));
  });
  test('validation: numeric id, numeric channel, since required, no unknown keys', async () => {
    await assertFails(set(ref(db('france'), 'live_games/abc'), entry(6)));
    await assertFails(set(ref(db('france'), 'live_games/603'), entry('6')));
    await assertFails(set(ref(db('france'), 'live_games/603'), { channel: 6, court: 1 }));
    await assertFails(set(ref(db('france'), 'live_games/603'), entry(6, { court: 'one' })));
    await assertFails(set(ref(db('france'), 'live_games/603'), entry(6, { hacked: true })));
    await assertFails(set(ref(db('admin'), 'live_games/abc'), entry(6)));
  });
  test('admin writes and removes any entry', async () => {
    await assertSucceeds(set(ref(db('admin'), 'live_games/501'), entry(6)));
    await assertSucceeds(set(ref(db('admin'), 'live_games/604'), entry(40)));
    await assertSucceeds(remove(ref(db('admin'), 'live_games/604')));
  });
});

describe('Playerzone link: app-style updates', () => {
  before(reseed);
  test('loading a game: match playerzone + new entry + old entry removed in one update', async () => {
    await assertSucceeds(update(ref(db('france')), {
      '/match-6/playerzone': { game_id: 700, main_game_id: null, event_id: 12 },
      '/match-6/updated_at': serverTimestamp(),
      '/live_games/700': { channel: 6, main_game_id: null, org: 'roundnetfrance', court: 1, since: serverTimestamp() },
      '/live_games/500': null,
    }));
    const d = db(null);
    const [link, gone] = await Promise.all([get(ref(d, 'match-6/playerzone/game_id')), get(ref(d, 'live_games/500'))]);
    if (link.val() !== 700 || gone.exists()) throw new Error('unexpected live_games state');
  });
  test('the whole update fails if it touches a foreign entry', async () => {
    await assertFails(update(ref(db('france')), {
      '/match-6/playerzone': { game_id: 701, main_game_id: null, event_id: 12 },
      '/live_games/701': { channel: 6, since: serverTimestamp() },
      '/live_games/501': null,
    }));
  });
  test('score writes with updated_at, and ending a game', async () => {
    await assertSucceeds(update(ref(db('france')), {
      '/match-6/score/set_1/team_a_score': 4, '/match-6/active_set': 1, '/match-6/updated_at': serverTimestamp() }));
    await assertSucceeds(update(ref(db('france')), { '/match-6/playerzone': null, '/live_games/700': null }));
    await assertFails(update(ref(db('france')), { '/match-1/playerzone': null }));
    await assertFails(set(ref(db('france'), 'match-1/updated_at'), serverTimestamp()));
  });
});

// Self-service sign-up (js/auth.js signUp(), addCourt(), removeCourt())
describe('self-service sign-up and courts', () => {
  before(reseed);
  const signUp = (who, org, channels, extra = {}) => ({
    [`/accounts/${UID[who]}`]: { org, role: 'operator', email: `${who}@example.test` },
    [`/orgs/${org}`]: { name: 'New Org', owner: UID[who], channels: Object.fromEntries(channels.map((c, i) => [c, i + 1])) },
    ...Object.fromEntries(channels.map((c) => [`/channel_registry/${c}`, org])),
    ...extra,
  });

  test('sign-up needs account, org and registry in one update', async () => {
    const d = db('newbie');
    await assertFails(set(ref(d, `accounts/${UID.newbie}`), { org: 'neworg', role: 'operator' }));
    await assertFails(set(ref(d, 'orgs/neworg'), { name: 'New Org', owner: UID.newbie, channels: { 100: 1 } }));
    const { [`/channel_registry/100`]: _, ...withoutRegistry } = signUp('newbie', 'neworg', [100]);
    await assertFails(update(ref(d), withoutRegistry));
  });
  test('no admin role, no foreign owner, no existing org', async () => {
    const d = db('newbie');
    const asAdmin = signUp('newbie', 'neworg', [100]);
    asAdmin[`/accounts/${UID.newbie}`] = { ...asAdmin[`/accounts/${UID.newbie}`], role: 'admin' };
    await assertFails(update(ref(d), asAdmin));
    const foreignOwner = signUp('newbie', 'neworg', [100]);
    foreignOwner['/orgs/neworg'] = { ...foreignOwner['/orgs/neworg'], owner: UID.newbie2 };
    await assertFails(update(ref(d), foreignOwner));
    await assertFails(update(ref(d), signUp('newbie', 'roundnetgermany', [100])));
  });
  test('no channel of another org, and none that was ever used', async () => {
    const d = db('newbie');
    await assertFails(update(ref(d), signUp('newbie', 'neworg', [100, 6])));
    await assertFails(update(ref(d), signUp('newbie', 'neworg', [100, 40])));
  });
  test('sign-up with three fresh channels works - and only once', async () => {
    const d = db('newbie');
    await assertSucceeds(update(ref(d), signUp('newbie', 'neworg', [100, 101, 102])));
    await assertFails(update(ref(d), signUp('newbie', 'neworg2', [103])));
    await assertSucceeds(set(ref(d, 'match-100/phase'), 'Final'));
  });
  test('a second sign-up cannot take claimed channels', async () => {
    await assertFails(update(ref(db('newbie2')), signUp('newbie2', 'otherneworg', [102])));
    await assertSucceeds(update(ref(db('newbie2')), signUp('newbie2', 'otherneworg', [110])));
  });
  test('owner adds a court with a claimed channel', async () => {
    const d = db('newbie');
    await assertFails(set(ref(d, 'orgs/neworg/channels/103'), 4));
    await assertFails(update(ref(d), { '/orgs/neworg/channels/110': 4, '/channel_registry/110': 'neworg' }));
    await assertSucceeds(update(ref(d), { '/orgs/neworg/channels/103': 4, '/channel_registry/103': 'neworg' }));
  });
  test('owner removes courts together with registry and match, never the last', async () => {
    const d = db('newbie');
    await assertFails(set(ref(d, 'channel_registry/101'), null));
    await assertSucceeds(update(ref(d), { '/match-100': null, '/orgs/neworg/channels/100': null, '/channel_registry/100': null }));
    await assertSucceeds(update(ref(d), { '/orgs/neworg/channels/101': null, '/channel_registry/101': null }));
    await assertSucceeds(update(ref(d), { '/orgs/neworg/channels/102': null, '/channel_registry/102': null }));
    await assertFails(update(ref(d), { '/orgs/neworg/channels/103': null, '/channel_registry/103': null }));
    await assertFails(set(ref(d, 'orgs/neworg/channels'), null));
  });
  test('nobody else changes a self-service org, and console orgs stay locked', async () => {
    await assertFails(update(ref(db('newbie2')), { '/orgs/neworg/channels/103': null, '/channel_registry/103': null }));
    await assertFails(set(ref(db('newbie2'), 'orgs/neworg/name'), 'x'));
    await assertFails(set(ref(db('newbie'), 'orgs/neworg/owner'), UID.newbie2));
    await assertFails(set(ref(db('newbie'), `accounts/${UID.newbie}/role`), 'admin'));
    await assertFails(update(ref(db('france')), { '/orgs/roundnetfrance/channels/120': 13, '/channel_registry/120': 'roundnetfrance' }));
    await assertFails(set(ref(db('france'), 'orgs/roundnetfrance/channels/6'), null));
  });
});

// Deleting an account (js/auth.js deleteAccount())
describe('deleting an account', () => {
  const ORG = { name: 'Solo Org', owner: UID.newbie, channels: { 300: 1, 301: 2 } };
  const seed = (extraAccounts = {}) => env.withSecurityRulesDisabled((ctx) => set(ref(ctx.database()), {
    ...SEED,
    orgs: { ...SEED.orgs, soloorg: ORG },
    accounts: { ...SEED.accounts, [UID.newbie]: { org: 'soloorg', role: 'operator' }, ...extraAccounts },
    channel_registry: { 300: 'soloorg', 301: 'soloorg' },
    'match-300': { phase: 'x' },
    live_games: { ...SEED.live_games, 502: { channel: 300, org: 'soloorg', court: 1, since: 1 } },
  }));
  const wipeOrg = {
    [`/accounts/${UID.newbie}`]: null, '/orgs/soloorg': null,
    '/channel_registry/300': null, '/channel_registry/301': null, '/match-300': null, '/match-301': null, '/live_games/502': null,
  };

  test('members of an org can list its accounts by query, nothing else', async () => {
    await seed({ [UID.colleague]: { org: 'soloorg', role: 'operator' } });
    const d = db('newbie');
    await assertSucceeds(get(query(ref(d, 'accounts'), orderByChild('org'), equalTo('soloorg'))));
    await assertFails(get(query(ref(d, 'accounts'), orderByChild('org'), equalTo('roundnetfrance'))));
    await assertFails(get(query(ref(d, 'accounts'), orderByChild('org'))));
    await assertFails(get(ref(d, 'accounts')));
    await assertFails(get(query(ref(db('orphan'), 'accounts'), orderByChild('org'), equalTo(null))));
    await assertFails(get(query(ref(db('stranger'), 'accounts'), orderByChild('org'), equalTo(null))));
  });
  test('last account of a self-service org deletes it with everything', async () => {
    await seed();
    const d = db('newbie');
    await assertFails(set(ref(d, `accounts/${UID.newbie}`), null)); // org would be left without its owner
    await assertFails(update(ref(d), { '/orgs/soloorg': null })); // org without the account
    await assertSucceeds(update(ref(d), wipeOrg));
  });
  test('with a colleague: ownership passes on, then the account goes', async () => {
    await seed({ [UID.colleague]: { org: 'soloorg', role: 'operator' } });
    const d = db('newbie');
    await assertFails(update(ref(d), { [`/accounts/${UID.newbie}`]: null, '/orgs/soloorg/owner': UID.france }));
    await assertSucceeds(update(ref(d), { [`/accounts/${UID.newbie}`]: null, '/orgs/soloorg/owner': UID.colleague }));
    await assertSucceeds(update(ref(db('colleague')), { '/orgs/soloorg/channels/301': null, '/channel_registry/301': null }));
  });
  test('nobody deletes or takes over a foreign org or account', async () => {
    await seed({ [UID.colleague]: { org: 'soloorg', role: 'operator' } });
    await assertFails(update(ref(db('colleague')), { [`/accounts/${UID.colleague}`]: null, '/orgs/soloorg': null }));
    await assertFails(set(ref(db('colleague'), 'orgs/soloorg/owner'), UID.colleague));
    await assertFails(set(ref(db('colleague'), `accounts/${UID.newbie}`), null));
    await assertFails(update(ref(db('france')), { [`/accounts/${UID.france}`]: null, '/orgs/roundnetfrance': null }));
  });
  test('console accounts delete only their own entry; the org stays', async () => {
    await seed();
    await assertSucceeds(set(ref(db('france'), `accounts/${UID.france}`), null));
    await assertFails(set(ref(db('france'), 'orgs/roundnetfrance/channels/6'), null));
  });
});

// Admins manage the courts of every org (js/auth.js addCourt() / removeCourt())
describe('admins manage courts of every org', () => {
  const seed = () => env.withSecurityRulesDisabled((ctx) => set(ref(ctx.database()), {
    ...SEED,
    orgs: { ...SEED.orgs, soloorg: { name: 'Solo Org', owner: UID.newbie, channels: { 300: 1 } } },
    accounts: { ...SEED.accounts, [UID.newbie]: { org: 'soloorg', role: 'operator' } },
    // backfilled channels of the console orgs (scripts/backfill-channel-registry.mjs)
    channel_registry: { 1: 'roundnetgermany', 20: 'roundnetgermany', 18: 'roundnetbelgium', 300: 'soloorg' },
  }));

  test('admin adds a court to a console org and a self-service org', async () => {
    await seed();
    const d = db('admin');
    await assertSucceeds(update(ref(d), { '/orgs/roundnetbelgium/channels/400': 2, '/channel_registry/400': 'roundnetbelgium' }));
    await assertSucceeds(update(ref(d), { '/orgs/soloorg/channels/401': 2, '/channel_registry/401': 'soloorg' }));
  });
  test('admin cannot take used or claimed channels', async () => {
    await seed();
    const d = db('admin');
    await assertFails(update(ref(d), { '/orgs/roundnetbelgium/channels/40': 2, '/channel_registry/40': 'roundnetbelgium' }));
    await assertFails(update(ref(d), { '/orgs/roundnetbelgium/channels/1': 2, '/channel_registry/1': 'roundnetbelgium' }));
  });
  test('admin removes courts of any org, never the last one', async () => {
    await seed();
    const d = db('admin');
    await assertSucceeds(update(ref(d), { '/match-20': null, '/orgs/roundnetgermany/channels/20': null, '/channel_registry/20': null }));
    await assertFails(update(ref(d), { '/orgs/roundnetbelgium/channels/18': null, '/channel_registry/18': null }));
    await assertFails(update(ref(d), { '/orgs/soloorg/channels/300': null, '/channel_registry/300': null }));
  });
  test('operators of console orgs still cannot', async () => {
    await seed();
    await assertFails(update(ref(db('germany2')), { '/orgs/roundnetgermany/channels/402': 7, '/channel_registry/402': 'roundnetgermany' }));
    await assertFails(update(ref(db('germany2')), { '/orgs/roundnetgermany/channels/20': null, '/channel_registry/20': null }));
  });
});
