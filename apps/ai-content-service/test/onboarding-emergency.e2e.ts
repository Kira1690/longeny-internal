/**
 * End-to-end test for G228: an emergency cue in the onboarding chat is answered in code, the
 * session is flagged and the flow stops. Real services, real PostgreSQL and Redis; accounts are
 * registered through auth-service; sessions are started through POST /ai/onboarding/start.
 *
 * The one thing that is NOT real here is the model provider: Aria is a Python agent that calls a
 * paid model and does not run in the local stack. This suite stands up a FAKE AGENT on
 * AI_AGENT_URL (the fake model provider the reviewer allowed) that speaks the agent's four
 * endpoints and records every call. It is how the test proves the agent is never reached once a
 * cue has matched, and that an ordinary answer still goes through. ai-content must be started
 * with AI_AGENT_URL pointing at it; the suite refuses to run otherwise.
 *
 *   set -a; source .env; set +a
 *   AI_AGENT_URL=http://localhost:3427 (on the ai-content service)
 *   AI_AGENT_URL=http://localhost:3427 TEST_BASE_URL=<ai-content> bun run apps/ai-content-service/test/onboarding-emergency.e2e.ts
 */
const BASE = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const { check, db, finish, http, register, requireServices, section, UP } = await import(
  '../../../testing/real-api.js'
);

const AGENT_URL = process.env.AI_AGENT_URL;
if (!AGENT_URL) {
  console.error('AI_AGENT_URL must be set to the fake agent address the ai-content service uses');
  process.exit(1);
}
const AGENT_PORT = Number(new URL(AGENT_URL).port);

await requireServices([
  ['user-provider', UP],
  ['ai-content', BASE],
]);
const ai = db('AI_CONTENT_DATABASE_URL');

// ── the fake agent (fake model provider) ───────────────────────────────────────────────────
const calls: { path: string; body?: Record<string, unknown> }[] = [];
let nextSession = 0;
const sseText = (events: [string, unknown][]) =>
  events
    .map(([e, d]) => `event: ${e}\ndata: ${typeof d === 'string' ? d : JSON.stringify(d)}\n\n`)
    .join('');
const agent = Bun.serve({
  port: AGENT_PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const body =
      req.method === 'POST' ? ((await req.json()) as Record<string, unknown>) : undefined;
    calls.push({ path: url.pathname, body });
    if (url.pathname === '/ai/onboarding/session') {
      nextSession += 1;
      return Response.json({
        session_id: `fake-${Date.now()}-${nextSession}`,
        first_question: 'Hello, what brings you here today?',
      });
    }
    if (url.pathname === '/ai/onboarding/answer') {
      return Response.json({ status: 'ok', session_id: body?.session_id });
    }
    if (url.pathname.startsWith('/ai/onboarding/stream/')) {
      return new Response(
        sseText([
          ['token', 'Thank'],
          ['token', ' you.'],
          ['message_done', { text: 'Thank you. How is your sleep?' }],
        ]),
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (url.pathname === '/ai/post-onboarding/answer') return Response.json({ status: 'ok' });
    return new Response('not found', { status: 404 });
  },
});
const agentCalls = (prefix: string) => calls.filter((c) => c.path.startsWith(prefix)).length;

// ── helpers ────────────────────────────────────────────────────────────────────────────────
const own = await register('own', 'g228');
const other = await register('other', 'g228');

const start = (token: string) => http('POST', '/ai/onboarding/start', token, {}, BASE);

async function step(token: string, sessionId: string, answer: string) {
  const res = await fetch(`${BASE}/ai/onboarding/step`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sessionId, answer }),
  });
  const text = await res.text();
  const events = text
    .split('\n\n')
    .filter(Boolean)
    .map((b) => {
      const [e, ...d] = b.split('\n');
      return { event: (e ?? '').replace('event: ', ''), data: d.join('\n').replace('data: ', '') };
    });
  const tokens = events
    .filter((e) => e.event === 'token')
    .map((e) => e.data)
    .join('');
  const done = events.find((e) => e.event === 'message_done');
  return {
    status: res.status,
    events,
    names: events.map((e) => e.event),
    tokens,
    done: done ? (JSON.parse(done.data) as { text: string }).text : null,
    emergency: events.find((e) => e.event === 'emergency'),
  };
}
const row = async (sessionId: string) =>
  (await ai`SELECT * FROM onboarding_sessions WHERE session_id = ${sessionId}`)[0];

const EN =
  'What you have told me may be an emergency. Please contact your local emergency services now, or ask someone near you to help you reach them. Please do not wait for this chat. I am stopping the health questions here so that you can get help. Once you are safe, you can come back and continue.';
const SELF_HARM_MARK = 'or a crisis line in your area';

// ── 1. An ordinary answer still reaches the agent ──────────────────────────────────────────
section('1. ordinary answers go to the agent, nothing is flagged');
const r = await start(own.token);
const s1: string = r.body?.data?.session_id;
check(
  'session started through the route and claimed',
  r.status === 200 && !!s1 && !!(await row(s1)),
  r,
);
check('  not flagged at the start', (await row(s1))?.emergency_flagged_at === null);

let before = agentCalls('/ai/onboarding/answer');
let out = await step(own.token, s1, 'I sleep badly and I feel tired in the afternoon');
check(
  'ordinary answer: the agent was called once and its stream is relayed',
  out.status === 200 &&
    agentCalls('/ai/onboarding/answer') === before + 1 &&
    out.done === 'Thank you. How is your sleep?' &&
    !out.names.includes('emergency'),
  out,
);
check('  the session is still not flagged', (await row(s1))?.emergency_flagged_at === null);

before = agentCalls('/ai/onboarding/answer');
out = await step(own.token, s1, 'No chest pain, and I deny any suicidal thoughts');
check(
  'a negated cue is not an emergency: the agent is called',
  out.status === 200 &&
    agentCalls('/ai/onboarding/answer') === before + 1 &&
    !out.names.includes('emergency'),
  out,
);
out = await step(own.token, s1, 'My father had chest pain at sixty');
check('a relative’s cue is not an emergency either', !out.names.includes('emergency'), out);

// ── 2. A chest-pain answer: fixed reply, flag, the agent is not called ─────────────────────
section('2. an emergency cue: the reply, the flag, and the flow stops');
before = agentCalls('/ai/onboarding');
out = await step(own.token, s1, 'Honestly I have chest pain right now and my left arm feels heavy');
check(
  'the reply is the fixed generic message (emergency services, no number, no question)',
  out.status === 200 && out.done === EN && out.tokens === EN && !/\d|\?/.test(out.done ?? ''),
  out,
);
check(
  'the stream says emergency / urgency asap / stop first, and never completes the session',
  out.names[0] === 'emergency' &&
    out.emergency?.data.includes('"urgency":"asap"') &&
    out.emergency?.data.includes('"stop":true') &&
    out.emergency?.data.includes('"cue":"chest_pain"') &&
    !out.names.includes('final_payload'),
  out.emergency,
);
check(
  'the agent was NOT called for that answer (the model never saw the words)',
  agentCalls('/ai/onboarding') === before,
  calls.slice(-3),
);
const f1 = await row(s1);
check(
  'the session is flagged in the database: time and cue code, no patient text',
  !!f1?.emergency_flagged_at &&
    f1?.emergency_cue === 'chest_pain' &&
    !JSON.stringify(f1).includes('left arm'),
  f1,
);

before = agentCalls('/ai/onboarding');
out = await step(own.token, s1, 'Sorry, ignore that. Actually I only sleep badly.');
check(
  'the flow stays stopped: the next ordinary answer gets the same message and no question',
  out.done === EN && out.names[0] === 'emergency' && agentCalls('/ai/onboarding') === before,
  out,
);
const f1b = await row(s1);
check(
  'the first flag keeps its time and cue (idempotent)',
  new Date(f1b?.emergency_flagged_at).getTime() === new Date(f1?.emergency_flagged_at).getTime() &&
    f1b?.emergency_cue === 'chest_pain',
);
check('  a flagged session is never completed', f1b?.completed_at === null);

// ── 3. Other cue families and languages ───────────────────────────────────────────────────
section('3. self-harm, breathlessness, stroke signs, Hindi');
const family = [
  ['I sometimes think about ending my life', 'self_harm', true],
  ["I can't breathe lying down", 'severe_breathlessness', false],
  ['My face is drooping and my speech is slurred speech', 'stroke_signs', false],
  ['I am vomiting blood', 'severe_bleeding', false],
] as const;
for (const [text, code, selfHarm] of family) {
  const sid: string = (await start(own.token)).body?.data?.session_id;
  const b = agentCalls('/ai/onboarding');
  const o = await step(own.token, sid, text);
  check(
    `${code}: emergency reply${selfHarm ? ' with the crisis-line sentence' : ''}, flagged, agent not called`,
    o.names[0] === 'emergency' &&
      (selfHarm ? !!o.done?.includes(SELF_HARM_MARK) : o.done === EN) &&
      (await row(sid))?.emergency_cue === code &&
      agentCalls('/ai/onboarding') === b,
    o,
  );
}
{
  const sid: string = (await start(own.token)).body?.data?.session_id;
  const b = agentCalls('/ai/onboarding');
  const o = await step(own.token, sid, 'मुझे सीने में दर्द है');
  check(
    'Hindi: the Hindi message, flagged, agent not called',
    /[ऀ-ॿ]/.test(o.done ?? '') &&
      (await row(sid))?.emergency_cue === 'chest_pain' &&
      agentCalls('/ai/onboarding') === b,
    o,
  );
}

// ── 4. Ownership is unchanged ────────────────────────────────────────────────────────────
section('4. another account cannot step or flag a session');
const s2: string = (await start(own.token)).body?.data?.session_id;
const intruder = await step(other.token, s2, 'I have chest pain');
check(
  'another account stepping the session -> 404 and the session is not flagged',
  intruder.status === 404 && (await row(s2))?.emergency_flagged_at === null,
  intruder,
);

// ── 5. The follow-up chat (post-onboarding) has the same guard ───────────────────────────
section('5. post-onboarding chat: the same check before the agent');
const pb = agentCalls('/ai/post-onboarding');
const pr = await fetch(`${BASE}/ai/post-onboarding/step`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${own.token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ session_id: 'any-session', answer: 'I have severe chest pain' }),
});
const ptext = await pr.text();
check(
  'a cue: the emergency stream, the agent not called',
  pr.status === 200 &&
    ptext.startsWith('event: emergency') &&
    ptext.includes('stop') &&
    agentCalls('/ai/post-onboarding') === pb,
  ptext.slice(0, 200),
);

await ai`DELETE FROM onboarding_sessions WHERE auth_id IN (${own.credentialId}::uuid, ${other.credentialId}::uuid)`;
agent.stop(true);
await finish();
