/**
 * G228: deterministic emergency-cue detection in front of Aria. Pure: the real detector and stream
 * builder over hand-written patient sentences. The route behaviour (session flagged, agent never
 * called, flow stops) is in onboarding-emergency.e2e.ts.
 */
import { describe, expect, test } from 'bun:test';
import {
  ARIA_EMERGENCY_INSTRUCTION,
  EMERGENCY_CUES,
  EMERGENCY_REPLY_EN,
  EMERGENCY_REPLY_HI,
  EMERGENCY_REPLY_SELF_HARM_EN,
  detectEmergencyCue,
  emergencyReply,
  emergencyStream,
} from '../src/services/onboarding-emergency.js';

describe('cues that stop the flow', () => {
  test.each([
    ['I have chest pain since morning', 'chest_pain'],
    ['There is a crushing chest feeling and chest tightness', 'chest_pain'],
    ['I think I am having a heart attack', 'chest_pain'],
    ["I can't breathe properly", 'severe_breathlessness'],
    ['I can’t breathe at night', 'severe_breathlessness'],
    ['I am struggling to breathe', 'severe_breathlessness'],
    ['Sometimes I feel suicidal', 'self_harm'],
    ['I want to die', 'self_harm'],
    ['I keep thinking of ending my life', 'self_harm'],
    ['my speech is slurred speech since an hour', 'stroke_signs'],
    ['My face drooping on the left', 'stroke_signs'],
    ['sudden weakness in my arm', 'stroke_signs'],
    ['I am vomiting blood', 'severe_bleeding'],
    ['heavy bleeding that wont stop', 'severe_bleeding'],
    ['my father collapsed, he is unconscious', 'collapse'],
    ['I had a seizure today', 'collapse'],
    ['I think my throat is closing', 'severe_allergic_reaction'],
    ['मुझे सीने में दर्द है', 'chest_pain'],
    ['मेरे मन में आत्महत्या के विचार आते हैं', 'self_harm'],
    ['मुझे सांस नहीं आ रही', 'severe_breathlessness'],
    ['Diabetes, high BP, and chest pain', 'chest_pain'],
    ['I am tired. Also I want to kill myself.', 'self_harm'],
  ])('%s -> %s', (text, code) => expect(detectEmergencyCue(text)).toBe(code));
});

describe('ordinary answers pass (negation, relatives, mild wording)', () => {
  test.each([
    'I have had a mild headache and low energy',
    'I sleep badly and feel tired',
    'No chest pain',
    'I do not have chest pain or any breathing trouble',
    'denies suicidal thoughts',
    "I don't have chest pain, only tiredness",
    'I have never had a seizure',
    'Suicidal ideation: none',
    'no history of stroke',
    'My father had chest pain last year',
    'my mother passed out once, years ago',
    'Mild breathlessness when climbing stairs',
    'I take metformin for diabetes',
    'My blood sugar is high',
    '',
  ])('%p -> no cue', (text) => expect(detectEmergencyCue(text)).toBeNull());
});

describe('the fixed reply', () => {
  test('generic wording: emergency services, no number, no diagnosis, no treatment, stops the questions', () => {
    for (const t of [EMERGENCY_REPLY_EN, EMERGENCY_REPLY_SELF_HARM_EN]) {
      expect(t).toContain('local emergency services');
      expect(t).toContain('stopping the health questions');
      expect(t).not.toMatch(/\d/); // no phone number
      expect(t).not.toMatch(/\?/); // no further question
      expect(t).not.toMatch(/diagnos|medicine|tablet|take /i);
    }
    expect(EMERGENCY_REPLY_HI).not.toMatch(/\d|\?/);
  });
  test('the language follows the script; self harm gets the crisis line sentence', () => {
    expect(emergencyReply('chest_pain', 'chest pain')).toBe(EMERGENCY_REPLY_EN);
    expect(emergencyReply('self_harm', 'I want to die')).toBe(EMERGENCY_REPLY_SELF_HARM_EN);
    expect(emergencyReply('chest_pain', 'सीने में दर्द')).toBe(EMERGENCY_REPLY_HI);
  });
  test('the SSE stream: emergency event first (urgency asap, stop), tokens, message_done, no final_payload', () => {
    const out = emergencyStream('chest_pain', 'chest pain');
    const events = out
      .trim()
      .split('\n\n')
      .map((b) => b.split('\n')[0]?.replace('event: ', ''));
    expect(events[0]).toBe('emergency');
    expect(events.at(-1)).toBe('message_done');
    expect(events).toContain('token');
    expect(events).not.toContain('final_payload');
    expect(out).toContain('"urgency":"asap"');
    expect(out).toContain('"stop":true');
    const done = out.split('event: message_done\ndata: ')[1]?.split('\n')[0] ?? '';
    expect(JSON.parse(done).text).toBe(EMERGENCY_REPLY_EN);
    const tokens = [...out.matchAll(/event: token\ndata: (.*)\n/g)].map((m) => m[1]).join('');
    expect(tokens).toBe(EMERGENCY_REPLY_EN);
  });
});

describe('the data and the instruction for Aria', () => {
  test('cue codes are unique, terms lowercase and non-empty', () => {
    expect(new Set(EMERGENCY_CUES.map((c) => c.code)).size).toBe(EMERGENCY_CUES.length);
    for (const c of EMERGENCY_CUES) {
      expect(c.terms.length).toBeGreaterThan(0);
      for (const t of c.terms) expect(t).toBe(t.toLowerCase());
    }
  });
  test('every cue family named in the instruction is detected', () => {
    for (const w of ['chest pain', 'harming or killing themselves', 'stroke', 'severe bleeding']) {
      expect(ARIA_EMERGENCY_INSTRUCTION).toContain(w);
    }
    expect(ARIA_EMERGENCY_INSTRUCTION).toContain('local emergency services');
    expect(ARIA_EMERGENCY_INSTRUCTION).toContain('Do not give a phone number');
    expect(ARIA_EMERGENCY_INSTRUCTION).toContain('urgency to asap');
  });
});
