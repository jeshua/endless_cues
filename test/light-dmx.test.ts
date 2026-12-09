// DMX on the wire: Art-Net, sACN and the Enttec USB frame checked byte by byte against the published
// specifications, and the sender checked on loopback sockets. Nothing here reaches a real network. USB DMX is
// checked against a pretended port and a pretended host: no serial port is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as dgram from 'dgram';
import * as artnet from '../core/light/artnet';
import * as sacn from '../core/light/sacn';
import { sendWhy } from '../core/net/why';
import * as usb from '../core/light/usb';
import { createLightOutput, broadcastAddresses, cidFor, USB_RETRY_MS } from '../core/light/output';
import * as patchLib from '../core/light/patch';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
interface Listener { sock: dgram.Socket; got: { b: Buffer; from: dgram.RemoteInfo }[]; port: number; close: () => void }
const listener = () => new Promise<Listener>((res) => { const s = dgram.createSocket('udp4'); const got: Listener['got'] = []; s.on('message', (b, from) => got.push({ b, from })); s.bind(0, '127.0.0.1', () => res({ sock: s, got, port: s.address().port, close: () => s.close() })); });
const until = async (fn: () => unknown, ms = 1500) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(10); } return false; };

test('ArtDmx: the header, sequence, port address and length, to the byte (Art-Net 4, ArtDmx)', () => {
  const p = artnet.artDmx({ universe: 0x1234, sequence: 7, physical: 2, data: [255, 128, 1, 0] });
  assert.deepEqual([...p], [
    0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00,      // "Art-Net\0"
    0x00, 0x50,                                          // OpOutput 0x5000, low byte first
    0x00, 0x0e,                                          // protocol 14, high byte first
    0x07,                                                // sequence
    0x02,                                                // physical
    0x34,                                                // SubUni: the low 8 bits of the port address
    0x12,                                                // Net: the high 7
    0x00, 0x04,                                          // length, high byte first
    0xff, 0x80, 0x01, 0x00,
  ]);
  // an odd number of levels is padded to an even length
  const odd = artnet.artDmx({ universe: 0, data: [9, 8, 7] });
  assert.equal(odd.length, 18 + 4);
  assert.deepEqual([...odd.subarray(16)], [0x00, 0x04, 9, 8, 7, 0]);
  // a full universe
  const full = artnet.artDmx({ universe: 1, sequence: 255, data: Buffer.alloc(512, 0xaa) });
  assert.equal(full.length, 530);
  assert.deepEqual([...full.subarray(12, 18)], [0xff, 0x00, 0x01, 0x00, 0x02, 0x00]);
  assert.deepEqual(artnet.parseDmx(full), { universe: 1, sequence: 255, physical: 0, data: Buffer.alloc(512, 0xaa) });
  assert.throws(() => artnet.artDmx({ universe: 32768, data: [0] }), /universe/);
  assert.throws(() => artnet.artDmx({ universe: 0, data: Buffer.alloc(513) }), /512/);
  assert.throws(() => artnet.artDmx({ universe: 0, data: [] }), /1 to 512/);
});

test('ArtPoll and ArtPollReply: the fields a node or another controller reads, at their offsets', () => {
  assert.deepEqual([...artnet.artPoll()], [0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00, 0x00, 0x20, 0x00, 0x0e, 0x00, 0x00]);
  const r = artnet.artPollReply({ ip: '10.0.0.5', mac: '02:aa:bb:cc:dd:ee', shortName: 'Endless Cues', longName: 'Endless Cues (show control)', universes: [0x0123, 0x0125, 0x0200] });
  assert.equal(r.length, 239);
  assert.deepEqual([...r.subarray(0, 10)], [0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00, 0x00, 0x21]);       // OpPollReply 0x2100
  assert.deepEqual([...r.subarray(10, 14)], [10, 0, 0, 5]);                                                     // the IP address
  assert.deepEqual([...r.subarray(14, 16)], [0x36, 0x19]);                                                      // port 0x1936, low byte first
  assert.equal(r[18], 0x01);                                                                                    // NetSwitch
  assert.equal(r[19], 0x02);                                                                                    // SubSwitch
  assert.equal(r.subarray(26, 44).toString('latin1').replace(/\0+$/, ''), 'Endless Cues');                      // short name: 18 bytes
  assert.equal(r[43], 0);
  assert.equal(r.subarray(44, 108).toString('latin1').replace(/\0+$/, ''), 'Endless Cues (show control)');      // long name: 64 bytes
  assert.deepEqual([...r.subarray(172, 174)], [0, 2]);                                                          // two ports in this Net and Sub-Net (0x0200 is another Net)
  assert.deepEqual([...r.subarray(174, 178)], [0x40, 0x40, 0, 0]);                                              // each can input onto the network
  assert.deepEqual([...r.subarray(186, 190)], [0x03, 0x05, 0, 0]);                                              // SwIn: the universe nibbles
  assert.equal(r[200], 0x01);                                                                                   // Style: a controller
  assert.deepEqual([...r.subarray(201, 207)], [0x02, 0xaa, 0xbb, 0xcc, 0xdd, 0xee]);                            // MAC
  assert.deepEqual([...r.subarray(207, 211)], [10, 0, 0, 5]);                                                   // BindIp
  assert.equal(r[212] & 0x08, 0x08);                                                                            // 15-bit port addresses
  // a name too long for its field is cut, and still ends in a null
  const long = artnet.artPollReply({ shortName: 'A name much longer than eighteen bytes' });
  assert.equal(long[43], 0);
  assert.equal(long.subarray(26, 43).toString('latin1'), 'A name much longe');
});

test('ArtPollReply from a node is read: its name, address and the universes it outputs', () => {
  const b = Buffer.alloc(239);
  Buffer.from('Art-Net\0').copy(b); b.writeUInt16LE(0x2100, 8);
  b.set([192, 168, 1, 50], 10);
  b[18] = 0x00; b[19] = 0x01;                    // Net 0, Sub-Net 1
  b.write('Node 4', 26, 'latin1'); b.write('A four-port node', 44, 'latin1');
  b.writeUInt16BE(2, 172);
  b[174] = 0x80; b[175] = 0x80;                  // two ports that output DMX from the network
  b[190] = 0x00; b[191] = 0x03;                  // SwOut
  assert.deepEqual(artnet.parsePollReply(b), { ip: '192.168.1.50', shortName: 'Node 4', longName: 'A four-port node', report: '', style: 0, ports: 2, outputs: [0x10, 0x13] });
  assert.equal(artnet.parsePollReply(artnet.artPoll()), null);
  assert.equal(artnet.kindOf(Buffer.from('not art-net at all')), null);
  assert.equal(artnet.kindOf(artnet.artPoll()), 'poll');
});

test('sACN: an E1.31 data packet, layer by layer, to the byte (ANSI E1.31-2018)', () => {
  const cid = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const p = sacn.dataPacket({ universe: 0x0102, cid, sequence: 9, data: Buffer.alloc(512, 0x7f), name: 'Endless Cues', priority: 100 });
  assert.equal(p.length, 638);
  // root layer
  assert.deepEqual([...p.subarray(0, 4)], [0x00, 0x10, 0x00, 0x00]);                                       // preamble 16, postamble 0
  assert.deepEqual([...p.subarray(4, 16)], [0x41, 0x53, 0x43, 0x2d, 0x45, 0x31, 0x2e, 0x31, 0x37, 0x00, 0x00, 0x00]);   // "ASC-E1.17\0\0\0"
  assert.deepEqual([...p.subarray(16, 18)], [0x72, 0x6e]);                                                 // flags 0x7, length 638 − 16 = 622 = 0x26e
  assert.deepEqual([...p.subarray(18, 22)], [0x00, 0x00, 0x00, 0x04]);                                     // VECTOR_ROOT_E131_DATA
  assert.deepEqual(p.subarray(22, 38), cid);
  // framing layer
  assert.deepEqual([...p.subarray(38, 40)], [0x72, 0x58]);                                                 // 638 − 38 = 600 = 0x258
  assert.deepEqual([...p.subarray(40, 44)], [0x00, 0x00, 0x00, 0x02]);                                     // VECTOR_E131_DATA_PACKET
  assert.equal(p.subarray(44, 108).toString('utf8').replace(/\0+$/, ''), 'Endless Cues');                  // source name, 64 bytes
  assert.equal(p[108], 100);                                                                               // priority
  assert.deepEqual([...p.subarray(109, 111)], [0, 0]);                                                     // no synchronisation
  assert.equal(p[111], 9);                                                                                 // sequence
  assert.equal(p[112], 0);                                                                                 // options
  assert.deepEqual([...p.subarray(113, 115)], [0x01, 0x02]);                                               // universe
  // DMP layer
  assert.deepEqual([...p.subarray(115, 117)], [0x72, 0x0b]);                                               // 638 − 115 = 523 = 0x20b
  assert.equal(p[117], 0x02);                                                                              // VECTOR_DMP_SET_PROPERTY
  assert.equal(p[118], 0xa1);
  assert.deepEqual([...p.subarray(119, 123)], [0x00, 0x00, 0x00, 0x01]);                                   // first address 0, increment 1
  assert.deepEqual([...p.subarray(123, 125)], [0x02, 0x01]);                                               // 513 values: the start code and 512 levels
  assert.equal(p[125], 0x00);                                                                              // DMX start code
  assert.deepEqual(p.subarray(126), Buffer.alloc(512, 0x7f));
  assert.deepEqual(sacn.parse(p), { universe: 258, sequence: 9, priority: 100, name: 'Endless Cues', terminated: false, cid, data: Buffer.alloc(512, 0x7f) });

  const end = sacn.dataPacket({ universe: 1, cid, sequence: 255, data: [], terminated: true });
  assert.equal(end.length, 126);
  assert.equal(end[112], 0x40);                                                                            // Stream_Terminated
  assert.deepEqual([...end.subarray(16, 18)], [0x70, 0x6e]);                                               // 126 − 16 = 110
  assert.throws(() => sacn.dataPacket({ universe: 0, cid, data: [] }), /universe/);
  assert.throws(() => sacn.dataPacket({ universe: 64000, cid, data: [] }), /universe/);
  assert.throws(() => sacn.dataPacket({ universe: 1, cid: Buffer.alloc(4), data: [] }), /CID/);
});

test('sACN: a universe’s multicast group is 239.255.<high>.<low>', () => {
  assert.equal(sacn.multicastAddress(1), '239.255.0.1');
  assert.equal(sacn.multicastAddress(256), '239.255.1.0');
  assert.equal(sacn.multicastAddress(63999), '239.255.249.255');
});

test('USB: an Enttec DMX USB Pro “send DMX” frame', () => {
  const f = usb.enttecProFrame(Buffer.alloc(512, 1));
  assert.equal(f.length, 518);
  assert.deepEqual([...f.subarray(0, 5)], [0x7e, 0x06, 0x01, 0x02, 0x00]);       // start, label 6, length 513 low byte first, DMX start code
  assert.equal(f[517], 0xe7);
  // fewer than 24 levels are padded up to 24: the widget's minimum
  const small = usb.enttecProFrame([255, 128]);
  assert.deepEqual([...small.subarray(0, 7)], [0x7e, 0x06, 25, 0, 0x00, 255, 128]);
  assert.equal(small.length, 5 + 1 + 24);
  assert.equal(small.at(-1), 0xe7);
});

test('broadcast addresses come from each network’s address and mask; loopback and IPv6 are left out', () => {
  const list = broadcastAddresses({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', internal: false, mac: 'aa:bb:cc:dd:ee:ff' }, { address: 'fe80::1', netmask: 'ffff::', family: 'IPv6', internal: false }],
    en5: [{ address: '2.0.0.9', netmask: '255.0.0.0', family: 'IPv4', internal: false }],
  } as unknown as Parameters<typeof broadcastAddresses>[0]);
  assert.deepEqual(list.map((i) => i.broadcast), ['192.168.1.255', '2.255.255.255']);
  assert.equal(cidFor('a').length, 16);
  assert.deepEqual(cidFor('a'), cidFor('a'));
  assert.notDeepEqual(cidFor('a'), cidFor('b'));
});

test('a dry run builds every packet and opens no socket', () => {
  let opened = 0;
  const fake = { createSocket() { opened++; throw new Error('a test run opened a socket'); } };
  const out = createLightOutput({ dgram: fake, dryRun: true });
  out.configure([{ id: 1, protocol: 'artnet', address: 0, host: '' }, { id: 2, protocol: 'sacn', address: 7, host: '' }], { on: true });
  const frames = new Map([[1, Buffer.alloc(512, 3)], [2, Buffer.alloc(512, 4)]]);
  assert.equal(out.send(frames), 2);
  assert.equal(out.send(frames), 2);
  assert.equal(opened, 0);
  assert.equal(artnet.parseDmx(out.last(1)!)!.data[0], 3);
  assert.equal(artnet.parseDmx(out.last(1)!)!.sequence, 2);
  assert.equal(sacn.parse(out.last(2)!)!.universe, 7);
  assert.equal(sacn.parse(out.last(2)!)!.sequence, 1);
  assert.equal(out.status().packets, 4);
  assert.equal(out.status().dryRun, true);
  out.close();
  assert.equal(sacn.parse(out.last(2)!)!.terminated, true);
  assert.equal(opened, 0);
});

test('nothing is made while the output is off, or with no universe set up', () => {
  const out = createLightOutput({ dryRun: true });
  out.configure([{ id: 1, protocol: 'artnet', address: 0 }], { on: false });
  assert.equal(out.send(new Map([[1, Buffer.alloc(512)]])), 0);
  out.configure([], { on: true });
  assert.equal(out.send(new Map([[1, Buffer.alloc(512)]])), 0);
  assert.equal(out.last(1), null);
});

test('the Art-Net sequence runs 1 to 255 and never 0', () => {
  const out = createLightOutput({ dryRun: true });
  out.configure([{ id: 1, protocol: 'artnet', address: 0 }], { on: true });
  const seen: number[] = [];
  for (let i = 0; i < 257; i++) { out.send(new Map([[1, Buffer.alloc(2)]])); seen.push(artnet.parseDmx(out.last(1)!)!.sequence); }
  assert.deepEqual(seen.slice(0, 3), [1, 2, 3]);
  assert.deepEqual(seen.slice(253), [254, 255, 1, 2]);
  assert.ok(!seen.includes(0));
});

test('on loopback: Art-Net and sACN universes arrive as sent, and an sACN stream says when it ends', async () => {
  const a = await listener(), s = await listener();
  const out = createLightOutput({ ports: { artnet: a.port, sacn: s.port }, listen: false, bindAddress: '127.0.0.1', name: 'Test' });
  out.configure([{ id: 1, protocol: 'artnet', address: 5, host: '127.0.0.1' }, { id: 2, protocol: 'sacn', address: 300, host: '127.0.0.1' }], { on: true });
  await sleep(50);
  const one = Buffer.alloc(512); one[0] = 255; one[511] = 17;
  const two = Buffer.alloc(512); two[9] = 99;
  out.send(new Map([[1, one], [2, two]]));
  assert.ok(await until(() => a.got.length >= 1 && s.got.length >= 1), 'both arrived');
  assert.deepEqual(artnet.parseDmx(a.got[0].b), { universe: 5, sequence: 1, physical: 0, data: one });
  const got = sacn.parse(s.got[0].b)!;
  assert.equal(got.universe, 300); assert.equal(got.name, 'Test'); assert.deepEqual(got.data, two);
  assert.equal(out.status().universes.find((u) => u.id === 1)!.packets, 1);
  // the output is switched off: three terminated packets, then silence
  out.configure([{ id: 1, protocol: 'artnet', address: 5, host: '127.0.0.1' }, { id: 2, protocol: 'sacn', address: 300, host: '127.0.0.1' }], { on: false });
  assert.ok(await until(() => s.got.length >= 4), 'the stream was terminated');
  assert.deepEqual(s.got.slice(1).map((g) => sacn.parse(g.b)!.terminated), [true, true, true]);
  const before = a.got.length;
  assert.equal(out.send(new Map([[1, one]])), 0);
  await sleep(60);
  assert.equal(a.got.length, before);
  out.close(); a.close(); s.close();
});

test('on loopback: DMX held back for a rehearsal makes its packets and sends none, until it is let go', async () => {
  const a = await listener();
  const out = createLightOutput({ ports: { artnet: a.port, sacn: a.port }, listen: false, bindAddress: '127.0.0.1', name: 'Test' });
  out.configure([{ id: 1, protocol: 'artnet', address: 5, host: '127.0.0.1' }], { on: true });
  await sleep(50);
  out.hold(true);
  const one = Buffer.alloc(512, 9);
  assert.equal(out.send(new Map([[1, one]])), 1);
  await sleep(120);
  assert.equal(a.got.length, 0, 'nothing left the computer');
  assert.equal(out.status().held, true);
  assert.equal(artnet.parseDmx(out.last(1)!)!.data[0], 9, 'the packet was still made');
  out.hold(false);
  out.send(new Map([[1, one]]));
  assert.ok(await until(() => a.got.length >= 1), 'sent again');
  out.close(); a.close();
});

test('on loopback: another controller’s ArtPoll is answered, and a node’s reply lists it', async () => {
  const other = await listener();                     // stands for everything else on the network
  const free = await listener(); const mine = free.port; free.close(); await sleep(20);
  const out = createLightOutput({ ports: { artnet: other.port }, listenPort: mine, bindAddress: '127.0.0.1', interfaces: () => ({}) });
  out.configure([{ id: 1, protocol: 'artnet', address: 3, host: '127.0.0.1' }], { on: true });
  assert.ok(await until(() => out.status().listing), 'listening');
  other.sock.send(artnet.artPoll(), mine, '127.0.0.1');
  assert.ok(await until(() => other.got.some((g) => artnet.kindOf(g.b) === 'pollReply')), 'answered the poll');
  const reply = other.got.find((g) => artnet.kindOf(g.b) === 'pollReply')!.b;
  assert.equal(reply.length, 239);
  assert.equal(reply[200], 0x01);
  assert.equal(reply[186], 0x03);
  // a node answers our poll
  const node = Buffer.alloc(239);
  Buffer.from('Art-Net\0').copy(node); node.writeUInt16LE(0x2100, 8); node.set([127, 0, 0, 1], 10); node.write('Dimmer rack', 26, 'latin1');
  node.writeUInt16BE(1, 172); node[174] = 0x80; node[190] = 0x03;
  other.sock.send(node, mine, '127.0.0.1');
  assert.ok(await until(() => out.status().nodes.length === 1), 'the node is listed');
  assert.deepEqual(out.status().nodes[0], { ip: '127.0.0.1', name: 'Dimmer rack', outputs: [3] });
  out.close(); other.close();
});

// ── USB DMX ─────────────────────────────────────────────────────────────

test('USB: an Open DMX frame is the start code and all 512 levels', () => {
  const f = usb.openDmxFrame([255, 128]);
  assert.equal(f.length, 513);
  assert.deepEqual([...f.subarray(0, 4)], [0, 255, 128, 0]);
  assert.throws(() => usb.openDmxFrame(new Uint8Array(513)), /512/);
  assert.equal(usb.SERIAL.open.baudRate, 250000);
  assert.equal(usb.SERIAL.open.stopBits, 2);
});

test('USB: the port is the one named, or the first FTDI interface; never a port that is not one', () => {
  const list = [
    { portId: 'a', portName: 'cu.Bluetooth-Incoming-Port' },
    { portId: 'b', portName: 'cu.debug-console' },
    { portId: 'c', portName: 'cu.usbserial-EN123456', vendorId: '1027', productId: '24577', serialNumber: 'EN123456' },
    { portId: 'd', portName: 'COM4', vendorId: '1027', productId: '24577' },
  ];
  assert.equal(usb.choosePort(list).port!.portId, 'c');
  assert.equal(usb.choosePort(list, '', new Set(['c'])).port!.portId, 'd', 'a second universe gets the next interface');
  assert.equal(usb.choosePort(list, 'com4').port!.portId, 'd');
  assert.equal(usb.choosePort(list, '/dev/cu.usbserial-EN123456').port!.portId, 'c', 'with or without /dev/');
  assert.equal(usb.choosePort(list, 'EN123456').port!.portId, 'c', 'or by its serial number');
  assert.equal(usb.choosePort(list, 'cu.debug-console').port!.portId, 'b', 'a port named outright is taken at its word');
  assert.match(usb.choosePort(list, 'ttyUSB9').why, /no serial port named ttyUSB9 \(found: cu\.usbserial-EN123456, COM4\)/);
  assert.match(usb.choosePort(list, 'COM4', new Set(['d'])).why, /another universe/);
  assert.match(usb.choosePort(list.slice(0, 2)).why, /no USB DMX interface found/);
  assert.equal(usb.choosePort([{ portId: 'x', portName: 'ttyUSB0' }]).port!.portId, 'x', 'Linux: an FTDI cable’s name is enough');
  assert.match(usb.choosePort(null).why, /no USB DMX interface found/);
});

test('Windows: an interface is found by its serial number, which Windows gives only inside where the device sits', () => {
  // (as Electron listed an Enttec DMX USB Pro on Windows 10 with FTDI's driver; the number is made up)
  const pro = { portId: 'p', portName: 'COM5', displayName: 'USB Serial Port', vendorId: '1027', productId: '24577', deviceInstanceId: 'FTDIBUS\\VID_0403+PID_6001+EN123456A\\0000' };
  const list = [{ portId: 'm', portName: 'COM1', displayName: 'Communications Port' }, pro];
  assert.equal(usb.choosePort(list).port!.portId, 'p');
  assert.equal(usb.choosePort(list, 'EN123456').port!.portId, 'p', 'the number on the interface (and a Mac’s), without FTDI’s channel letter');
  assert.equal(usb.choosePort(list, 'en123456a').port!.portId, 'p', 'or with it, in any case');
  assert.equal(usb.choosePort(list, 'COM5').port!.portId, 'p');
  assert.match(usb.choosePort(list, 'EN123457').why, /no serial port named EN123457 \(found: COM5\)/);
  assert.equal(usb.choosePort([{ portId: 'u', portName: 'COM7', vendorId: '1027', deviceInstanceId: 'USB\\VID_0403&PID_6001\\EN654321' }], 'EN654321').port!.portId, 'u', 'a driver that lists the USB device itself');
  assert.match(usb.choosePort(list, 'EN12345').why, /no serial port named/, 'a part of the number is not the number');
});

/** A port that keeps what it is given; `gate` holds each write until it is let through. */
function fakePort({ gated = false } = {}) {
  const log: (string | Uint8Array)[] = [];
  let let_: (() => void) | null = null, fail = '';
  return {
    log,
    port: {
      write: (b: Uint8Array) => { if (fail) return Promise.reject(new Error(fail)); log.push(b); return gated ? new Promise<void>((r) => { let_ = r; }) : Promise.resolve(); },
      setBreak: (on: boolean) => { if (fail) return Promise.reject(new Error(fail)); log.push(on ? 'break' : 'mark'); return Promise.resolve(); },
    },
    pass() { const f = let_; let_ = null; if (f) f(); },
    break_(why: string) { fail = why; },
    frames: () => log.filter((x): x is Uint8Array => typeof x !== 'string'),
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test('USB, a Pro: a frame is written when the levels change, one write at a time, and only the newest of what waited', async () => {
  const p = fakePort({ gated: true });
  const s = usb.createUsbSender({ kind: 'pro', port: p.port });
  s.set(Buffer.alloc(512));                    // the first look goes out even though it is all zeros
  await tick();
  assert.equal(p.frames().length, 1);
  assert.deepEqual([...p.frames()[0].subarray(0, 5)], [0x7e, 6, 0x01, 0x02, 0]);
  s.set(Buffer.alloc(512, 10)); s.set(Buffer.alloc(512, 20)); s.set(Buffer.alloc(512, 30));      // while the first is still being written
  await tick();
  assert.equal(p.frames().length, 1, 'nothing more until the write is done');
  p.pass(); await tick();
  assert.equal(p.frames().length, 2);
  assert.equal(p.frames()[1][5], 30, 'the newest levels, not each in turn');
  p.pass(); await tick();
  s.set(Buffer.alloc(512, 30));                // the same again: the widget is repeating it already
  await tick();
  assert.equal(p.frames().length, 2);
  assert.equal(s.frames(), 2);
  assert.ok(!p.log.includes('break'), 'a Pro makes its own break');
});

test('USB, an Open DMX cable: break, mark, the frame, over and over with the newest levels, until stopped', async () => {
  const p = fakePort();
  const slept: number[] = [];
  let go: (() => void) | null = null;
  const sleep = (ms: number) => { slept.push(ms); return ms === usb.OPEN_TIMING.frameMs ? new Promise<void>((r) => { go = r; }) : Promise.resolve(); };
  const s = usb.createUsbSender({ kind: 'open', port: p.port, sleep });
  await tick();
  assert.deepEqual(p.log.map((x) => (typeof x === 'string' ? x : `frame ${x.length}`)), ['break', 'mark', 'frame 513']);
  assert.deepEqual(slept, [usb.OPEN_TIMING.breakMs, usb.OPEN_TIMING.markMs, usb.OPEN_TIMING.frameMs]);
  s.set([1, 2, 3]);
  go!(); await tick();
  assert.equal(p.frames().length, 2);
  assert.deepEqual([...p.frames()[1].subarray(0, 4)], [0, 1, 2, 3]);
  s.stop(); go!(); await tick();
  assert.equal(p.frames().length, 2, 'nothing after it is stopped');
});

test('USB: a port that fails is said once, and nothing more is written to it', async () => {
  const p = fakePort();
  const said: string[] = [];
  const s = usb.createUsbSender({ kind: 'pro', port: p.port, failed: (why) => said.push(why) });
  s.set([1]); await tick();
  p.break_('The device has been lost.');
  s.set([2]); await tick();
  s.set([3]); await tick();
  assert.deepEqual(said, ['The device has been lost.']);
  assert.equal(s.running(), false);
  assert.equal(p.frames().length, 1);
});

test('USB: a universe in the patch has a kind of interface and a port, and no address to get wrong', () => {
  const c = patchLib.compile({ on: true, universes: [{ id: 1, protocol: 'usb', device: 'open', port: ' ttyUSB0 ', address: 99999 }, { id: 2, protocol: 'usb' }], instruments: [{ name: 'a', fixture: 'dimmer', universe: 1, address: 1 }] });
  assert.deepEqual(c.problems, []);
  assert.deepEqual(c.universes, [{ id: 1, protocol: 'usb', address: 0, host: '', device: 'open', port: 'ttyUSB0' }, { id: 2, protocol: 'usb', address: 0, host: '', device: 'pro', port: '' }]);
});

/** Whoever has the serial ports, pretended: what it was asked, in order. */
function fakeUsb() {
  const asked: string[] = [];
  return { asked, usb: { open: (id: number, w: { kind: string; port: string }) => { asked.push(`open ${id} ${w.kind} ${w.port || '-'}`); }, levels: (id: number, d: Buffer) => { asked.push(`levels ${id} ${d[0]}`); }, close: (id: number) => { asked.push(`close ${id}`); } } };
}

test('USB out: the interface is opened when DMX is on, given levels when they change and once a second, and let go', () => {
  const f = fakeUsb();
  let t = 0;
  const out = createLightOutput({ usb: f.usb, now: () => t });
  const u = [{ id: 1, protocol: 'usb', address: 0, device: 'open', port: 'ttyUSB0' }];
  out.configure(u, { on: false });
  assert.deepEqual(f.asked, [], 'nothing is opened while Send DMX is off');
  out.configure(u, { on: true });
  assert.deepEqual(f.asked, ['open 1 open ttyUSB0']);
  out.send(new Map([[1, Buffer.alloc(512, 5)]]));
  assert.equal(f.asked.length, 1, 'no levels until the port is open');
  out.usbState(1, { state: 'open', name: 'ttyUSB0' });
  assert.equal(out.status().universes[0].to, 'ttyUSB0');
  out.send(new Map([[1, Buffer.alloc(512, 5)]]));
  out.send(new Map([[1, Buffer.alloc(512, 5)]]));                 // the same: not handed over again
  t += 500; out.send(new Map([[1, Buffer.alloc(512, 6)]]));
  t += 1000; out.send(new Map([[1, Buffer.alloc(512, 6)]]));      // a second on: said again, changed or not
  assert.deepEqual(f.asked.slice(1), ['levels 1 5', 'levels 1 6', 'levels 1 6']);
  assert.equal(out.last(1)!.length, 513, 'the frame as an Open DMX cable takes it is kept for a test to see');
  out.configure(u, { on: true });
  assert.equal(f.asked.length, 4, 'the same patch again changes nothing');
  out.configure([{ ...u[0], device: 'pro' }], { on: true });
  assert.deepEqual(f.asked.slice(4), ['close 1', 'open 1 pro ttyUSB0'], 'another kind of interface: let go, and opened as that');
  assert.equal(out.status().universes[0].to, '', 'and the row no longer names the port it had');
  out.configure(u, { on: false });
  assert.equal(f.asked.at(-1), 'close 1');
  out.close();
});

test('USB out: an interface that is not there, or goes, is said and looked for again every 2 s', () => {
  const f = fakeUsb();
  let t = 0;
  const out = createLightOutput({ usb: f.usb, now: () => t });
  out.configure([{ id: 1, protocol: 'usb', address: 0 }], { on: true });
  out.usbState(1, { state: 'failed', detail: 'no USB DMX interface found: is it plugged in?' });
  assert.match(out.status().universes[0].error, /is it plugged in/);
  const frame = new Map([[1, Buffer.alloc(512)]]);
  t += USB_RETRY_MS - 1; out.send(frame);
  assert.equal(f.asked.length, 1, 'not before 2 s');
  t += 1; out.send(frame);
  assert.deepEqual(f.asked, ['open 1 pro -', 'open 1 pro -']);
  out.usbState(1, { state: 'open', name: 'COM3' });
  assert.equal(out.status().universes[0].error, '');
  out.send(frame);
  out.usbState(1, { state: 'lost', detail: 'the USB DMX interface was unplugged' });
  assert.match(out.status().universes[0].error, /unplugged/);
  out.send(frame);
  assert.equal(f.asked.at(-1), 'levels 1 0', 'nothing is handed to a port that has gone');
  t += USB_RETRY_MS; out.send(frame);
  assert.equal(f.asked.at(-1), 'open 1 pro -');
  out.usbGone('the audio window restarted');
  assert.match(out.status().universes[0].error, /restarted/);
  out.usbState(7, { state: 'open' });                             // (about a universe nobody asked for: ignored)
  out.close();
});

test('USB out: a test run and a rehearsal hold open no port and hand over no levels; with nobody to open one it says so', () => {
  const f = fakeUsb();
  const dry = createLightOutput({ usb: f.usb, dryRun: true });
  dry.configure([{ id: 1, protocol: 'usb', address: 0 }], { on: true });
  assert.equal(dry.send(new Map([[1, Buffer.alloc(512, 9)]])), 1);
  assert.deepEqual(f.asked, []);
  assert.deepEqual([...dry.last(1)!.subarray(0, 6)], [0x7e, 6, 0x01, 0x02, 0, 9]);
  dry.close();

  const out = createLightOutput({ usb: f.usb });
  out.configure([{ id: 1, protocol: 'usb', address: 0 }], { on: true });
  out.usbState(1, { state: 'open', name: 'COM3' });
  out.hold(true);
  out.send(new Map([[1, Buffer.alloc(512, 9)]]));
  assert.deepEqual(f.asked, ['open 1 pro -'], 'held back: nothing is handed over');
  out.hold(false);
  out.send(new Map([[1, Buffer.alloc(512, 9)]]));
  assert.equal(f.asked.at(-1), 'levels 1 9');
  out.close();

  const alone = createLightOutput({});
  alone.configure([{ id: 1, protocol: 'usb', address: 0 }], { on: true });
  alone.send(new Map([[1, Buffer.alloc(512)]]));
  assert.match(alone.status().universes[0].error, /needs the app/);
  alone.close();
});

test('a universe that names its network: sACN multicast leaves by that network’s own socket, Art-Net broadcasts on it alone, and a network that has gone gets nothing', () => {
  type Sent = { to: string; port: number; from: string; multicastBy: string };
  const sent: Sent[] = [];
  const fake = { createSocket() {
    const sock = { local: '', by: '',
      on() { return sock; }, unref() {}, close() {}, setBroadcast() {},
      bind(_port: number, address: unknown, done?: () => void) { sock.local = typeof address === 'string' ? address : ''; const cb = typeof address === 'function' ? address as () => void : done; if (cb) cb(); },
      setMulticastInterface(a: string) { sock.by = a; },
      send(_p: Buffer, port: number, to: string, cb?: (e: null) => void) { sent.push({ to, port, from: sock.local, multicastBy: sock.by }); if (cb) cb(null); } };
    return sock;
  } } as unknown as NonNullable<Parameters<typeof createLightOutput>[0]>['dgram'];
  let nets: Record<string, object[]> = {
    en0: [{ address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    en7: [{ address: '10.0.0.5', netmask: '255.0.0.0', family: 'IPv4', internal: false }],
  };
  const out = createLightOutput({ dgram: fake, listen: false, interfaces: () => nets as unknown as ReturnType<typeof import('os').networkInterfaces> });
  out.configure([
    { id: 1, protocol: 'sacn', address: 1, host: '', iface: 'en7' },          // the lighting network, by name
    { id: 2, protocol: 'sacn', address: 2, host: '' },                        // the system chooses
    { id: 3, protocol: 'artnet', address: 0, host: '', iface: '10.0.0.5' },   // the same network, by its address
    { id: 4, protocol: 'artnet', address: 1, host: '' },                      // every network
    { id: 5, protocol: 'sacn', address: 5, host: '10.0.0.77', iface: 'en7' }, // an address of its own finds its own way
  ], { on: true });
  const frames = new Map([1, 2, 3, 4, 5].map((id) => [id, Buffer.alloc(512, id)]));
  out.send(frames);
  const to = (addr: string) => sent.filter((x) => x.to === addr);
  assert.deepEqual(to('239.255.0.1').map((x) => [x.from, x.multicastBy]), [['10.0.0.5', '10.0.0.5']], 'bound to the lighting network’s address, and told its multicast leaves by it');
  assert.deepEqual(to('239.255.0.2').map((x) => [x.from, x.multicastBy]), [['', '']], 'no network named: as before');
  assert.deepEqual(to('10.255.255.255').length, 2, 'universe 3 on its own network, and universe 4 on both');
  assert.deepEqual(to('192.168.1.255').length, 1, 'universe 4 alone');
  assert.deepEqual(to('10.0.0.77').map((x) => x.from), [''], 'sent to one receiver: the shared socket');
  assert.match(out.status().universes.find((u) => u.id === 1)!.to, /multicast 239\.255\.0\.1 by en7/);
  // the lighting network is unplugged: nothing for it leaves by the Wi-Fi instead, and it says so
  nets = { en0: nets.en0 };
  sent.length = 0;
  out.send(frames);
  assert.deepEqual(sent.map((x) => x.to).sort(), ['10.0.0.77', '192.168.1.255', '239.255.0.2']);
  assert.match(out.status().universes.find((u) => u.id === 1)!.error, /the network en7 is not on this computer \(now\): nothing is sent/);
  assert.match(out.status().universes.find((u) => u.id === 3)!.error, /not on this computer/);
  // and back: it goes again by itself
  nets = { en0: nets.en0, en7: [{ address: '10.0.0.5', netmask: '255.0.0.0', family: 'IPv4', internal: false }] };
  sent.length = 0;
  out.send(frames);
  assert.equal(to('239.255.0.1').length, 1);
  assert.equal(out.status().universes.find((u) => u.id === 1)!.error, '');
  out.close();
});

test('“no route to host” says where to look on a Mac, where it is usually the Local Network permission', () => {
  assert.equal(sendWhy({ code: 'EHOSTUNREACH', message: 'send EHOSTUNREACH 10.0.0.9:6454' }, '10.0.0.9', 'darwin'), '10.0.0.9 cannot be reached from this computer (if it is on this network, allow Endless Cues in System Settings ▸ Privacy & Security ▸ Local Network)');
  assert.equal(sendWhy({ code: 'ENETUNREACH' }, '10.0.0.9', 'win32'), '10.0.0.9 cannot be reached from this computer');
  assert.equal(sendWhy({ code: 'EMSGSIZE', message: 'message too long' }, '10.0.0.9', 'darwin'), 'message too long');
});
