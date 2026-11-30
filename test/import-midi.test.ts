import test from 'node:test';
import assert from 'node:assert/strict';
import { midiText, timecodeOf, timecodeText } from '../core/import/qlab';
import * as midi from '../core/net/midi';

test('a QLab MIDI cue’s pressure and pitch bend come across as text this sends', () => {
  const voice = (status: number, byte1: number, byte2: number, more = {}) => midiText({ messageType: 1, status, byte1, byte2, channel: 1, ...more });
  assert.equal(voice(2, 60, 90), 'key pressure 60 90');
  assert.equal(voice(5, 77, 0, { channel: 3 }), 'pressure 77 ch 3');
  assert.equal(voice(6, 0, 64), 'bend 8192');                                    // two bytes, low then high
  assert.equal(voice(6, 0, 0, { byteCombo: 16383 }), 'bend 16383');              // or the one number, if the cue has it
  assert.equal(voice(6, 0, 0, { byteCombo: -8192 }), 'bend 0');                  // …written around zero
  assert.equal(voice(3, 7, 100), 'cc 7 100');
  for (const t of [voice(2, 60, 90), voice(5, 77, 0), voice(6, 0, 64)]) assert.doesNotThrow(() => midi.encode(midi.parseText(t)));
});

test('a QLab Timecode cue is read by its field names, and what could not be read is said', () => {
  // (LTCChannel counts from 0, as QLab 5.6 saves it: 2 is the third output)
  assert.deepEqual(timecodeOf({ startTimecode: '10:00:00:00', outputType: 1, LTCChannel: 2, duration: 90, framerate: 25 }),
    { cue: { timecode: '10:00:00:00', fps: '25', output: 'ltc', channel: 3, duration: 90 }, unsure: [], was: '', here: '' });
  assert.deepEqual(timecodeOf({ startTimecode: { hours: 1, minutes: 2, seconds: 3, frames: 4 }, outputType: 0, smpteFormat: 29.97 }),
    { cue: { timecode: '01:02:03:04', fps: '29.97df', output: 'mtc' }, unsure: [], was: '', here: '' });
  // nothing it knows how to read: a cue as a new one is, and both things named
  assert.deepEqual(timecodeOf({ startTimecode: 3600 }), { cue: { timecode: '01:00:00:00', fps: '30', output: 'mtc' }, unsure: ['its start time', 'its frame rate'], was: '', here: '' });
  // a start the rate does not have (frame 27 at 25) is not kept
  assert.deepEqual(timecodeOf({ startTimecode: '00:00:01:27', framerate: 25 }).unsure, ['its start time']);
});

test('QLab keeps a timecode in ticks of real time: a rate at video speed takes 0.1% longer to count to the same label', () => {
  const tc = (ticks: number, fps: number, drop = false, slow = false) => ({ F53TimecodeCommonTicks: ticks, F53TimecodeFramerate: { F53FramerateFramesPerSecond: fps, F53FramerateDropFrame: drop, F53FramerateVideoSpeed: slow } });
  // as QLab 5.6 saved them: 29.97 without drops, 01:00:00:00 is 3603.6 s
  assert.equal(timecodeText(tc(172972800000, 30, false, true)), '01:00:00:00');
  assert.equal(timecodeText(tc(172800000000, 30)), '01:00:00:00', 'at a true 30 it is 3600 s');
  assert.equal(timecodeText(tc(172800000000, 25)), '01:00:00:00');
  assert.equal(timecodeText(tc(172972800000, 24, false, true)), '01:00:00:00', '23.976 the same way');
  // 29.97 drop frame at video speed: ten hours of the clock is 10:00:00;00 (1,078,920 frames at 30000/1001 a second)
  assert.equal(timecodeText(tc(Math.round(1078920 * 1001 / 30000 * 48e6), 30, true, true)), '10:00:00;00');
  // QLab's own "30 drop" is not at video speed: a true 30 frames a second with drop-frame numbers. What QLab 5.6.3
  // itself says of a Timecode cue starting 3600 s, 36000 s and 61.5 s in:
  assert.equal(timecodeText(tc(3600 * 48e6, 30, true, false)), '01:00:03;18');
  assert.equal(timecodeText(tc(36000 * 48e6, 30, true, false)), '10:00:36;00');
  assert.equal(timecodeText(tc(61.5 * 48e6, 30, true, false)), '00:01:01;17');
  assert.equal(timecodeText(tc(35964 * 48e6, 30, true, false)), '10:00:00;00');
  assert.deepEqual([timecodeOf({ startTimecode: tc(3600 * 48e6, 30, true, false) }).was, timecodeOf({ startTimecode: tc(3600 * 48e6, 30, true, false) }).here], ['30 with drop-frame numbers', 'slower']);
  assert.equal(timecodeText(tc(1, 60)), null, 'a rate this has no way to count in');
  // a Timecode cue at 29.97 without drops: it comes across at its own label, counted at 30, and says what that costs
  const r = timecodeOf({ startTimecode: tc(172972800000 + Math.round(48e6 * 1001 / 30000 * 15), 30, false, true), outputType: 0 });
  assert.deepEqual(r, { cue: { timecode: '01:00:00:15', fps: '30', output: 'mtc' }, unsure: [], was: '29.97 without drops', here: 'faster' });
  assert.equal(timecodeOf({ startTimecode: tc(172972800000, 24, false, true) }).was, '23.976');
});
