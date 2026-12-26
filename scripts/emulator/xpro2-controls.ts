// node scripts/emulator/xpro2-controls.ts FWUP0008.DAT [--check]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import panel from '../../catalog/bodies/xpro2/controls.json' with { type: 'json' };
import firmware from '../../catalog/firmware/xpro2/5.11/firmware.json' with { type: 'json' };
import { stockImage } from './xpro2-startup.ts';

// A32 MOVW/MOVT split their 16-bit operand around the destination register.
function immediate(word: number) {
  return ((word >>> 4) & 0xf000) | (word & 0xfff);
}

function addressAt(ram: Buffer, pc: number) {
  const lo = ram.readUInt32LE(pc);
  const hi = ram.readUInt32LE(pc + 4);
  assert.equal((lo & 0xfff0f000) >>> 0, 0xe3003000);
  assert.equal((hi & 0xfff0f000) >>> 0, 0xe3403000);
  return immediate(lo) + immediate(hi) * 0x10000;
}

// X-Pro2 5.11 uses a jump table indexed by
// physical key minus 2. Each arm loads the UI event into r4. Dial cases
// first set a flag, and the default case returns the no-event sentinel.
function translatedEvent(ram: Buffer, pc: number) {
  if (pc === 0xae1114) return undefined;
  if (ram.readUInt32LE(pc + 12) === 0xe5c32000) pc += 16; // strb r2, [r3]
  const word = ram.readUInt32LE(pc);
  assert.equal((word >>> 12) & 15, 4);
  if (word >>> 20 === 0xe30) return immediate(word);
  assert.equal(word >>> 12, 0xe3a04);
  const rotation = ((word >>> 8) & 15) * 2;
  const value = word & 255;
  return ((value >>> rotation) | (value << (32 - rotation))) >>> 0;
}

function controls(ram: Buffer) {
  const digest = (start: number, length: number) =>
    createHash('sha256')
      .update(ram.subarray(start, start + length))
      .digest('hex');
  // The configuration reader at 0xb94708 loads the base through this pointer.
  assert.equal(addressAt(ram, 0xb94710), firmware.generated_facts.cfgdata_location.address);
  assert.equal(ram.readUInt32LE(0xb94718), 0xe5934000); // ldr r4, [r3]

  const debugKeys: { name: string; event: number }[] = [];
  for (let p = 0x17df6d0; ; p += 16) {
    const event = ram.readUInt32LE(p + 12);
    if (event === 0xffffffff) break;
    const name = ram.toString('ascii', p, p + 12).split('\0')[0];
    assert.match(name, /^[!-~]+$/);
    debugKeys.push({ name, event });
  }
  const events = new Map<number, number>();
  const address = 0xae08d8;
  assert.equal(ram.readUInt32LE(address - 16), 0xe2403002); // sub r3, r0, #2
  assert.equal(ram.readUInt32LE(address - 12), 0xe353007e); // cmp r3, #126
  const tableSize = 127 * 4;
  for (let i = 0; i < tableSize; i += 4) {
    const event = translatedEvent(ram, ram.readUInt32LE(address + i));
    if (event !== undefined) events.set(i / 4 + 2, event);
  }

  // Only claim the ADC ladder exercised in the stock research profile
  // and the two combined contacts in research/xpro2/storage. Other rows
  // (including the shutter events from accessories) stay unclaimed.
  const { selector, menu_ok_button, disp_back_button, shutter_button } = panel.controls;
  const adc = new Map(
    Object.entries(selector.behavior.directions).map(([id, key]) => [key.name, 'selector.' + id]),
  );
  adc.set(menu_ok_button.behavior.press.name, 'menu_ok_button');
  adc.set(disp_back_button.behavior.press.name, 'disp_back_button');
  const stages = shutter_button.behavior.stages.full_press;
  const lookup = 0xb46d90;
  const base = addressAt(ram, lookup + 8);
  const stride = ram.readUInt8(0xb46dd8); // add r3, r3, #28
  const count = ram.readUInt8(0xb46ddc); // cmp r2, #103
  const inputs = [];
  for (let index = 0; index < count; index++) {
    const p = base + index * stride;
    const physical_key = ram.readUInt32LE(p);
    const kind = ram.readUInt8(p + 9);
    const source = ram.readUInt32LE(p + 12);
    const lower = ram.readUInt16LE(p + 16);
    const upper = ram.readUInt16LE(p + 18);
    const witness = { physical_key, input_kind: 'kind_' + kind, source, lower, upper };
    const event = events.get(physical_key);
    assert.ok(event !== undefined, 'missing event for scanner row ' + index);
    const debug_key: string | undefined = debugKeys.find((key) => key.event === event)?.name;
    let owner: string | undefined;
    let electrical;
    if (kind === 1 && source === 3 && debug_key && adc.has(debug_key)) {
      owner = adc.get(debug_key);
      electrical = {
        kind: 'adc',
        connection_id: 'controls-adc-3',
        intervals: [{ kind: 'configuration_u16', lower, upper }],
      };
    } else if (kind === 4 && source < stages.length) {
      assert.equal(debug_key, stages[source].name);
      owner = 'shutter_button';
      electrical = {
        kind: 'gpio',
        connection_id: shutter_button.connection_ids[source],
        expected_level: false,
        scanner: { kind: 'combined', source, lower, upper },
      };
    }
    const target = owner ? { kind: 'control', control_id: owner } : { kind: 'unclaimed' };
    inputs.push({
      id: 'row-' + index,
      event,
      debug_key,
      target,
      scanner: { index, witness },
      electrical,
    });
  }
  assert.equal(inputs.filter((row) => row.electrical).length, adc.size + stages.length);
  const reader = 0xb495a0;
  assert.equal(ram.readUInt32LE(reader + 36), 0xe5d30015); // ldrb r0, [r3, #21]
  assert.equal(ram.readUInt32LE(reader + 40), 0xe3500001); // cmp r0, #1
  return {
    $schema: 'https://fujimod.com/schemas/control-ids.schema.json',
    schema: 1,
    id: firmware.id + '-control-ids',
    firmware_id: firmware.id,
    scanner: { base, count, stride, lookup, sha256: digest(base, count * stride) },
    input_readers: {
      scanner: {
        stable_offset: 21,
        stable_width: 1,
        pressed_value: 1,
        released_value: 0,
        routine: { address: reader, size: 64, sha256: digest(reader, 64) },
      },
    },
    event_translation: {
      address,
      stride: 4,
      sha256: digest(address, tableSize),
      rows: Array.from(events, ([physical_key, event]) => ({ physical_key, event })),
    },
    debug_keys: debugKeys,
    inputs,
    undelivered_rows: [],
    interfaces: {},
  };
}

const [, , path, flag] = process.argv;
assert.ok(path && (!flag || flag === '--check'), 'expected FWUP0008.DAT [--check]');
const output = new URL(
  '../../catalog/firmware/xpro2/5.11/control-ids.generated.json',
  import.meta.url,
);
const text = JSON.stringify(controls(stockImage(path)), null, 2) + '\n';
if (flag) assert.equal(readFileSync(output, 'utf8'), text);
else writeFileSync(output, text);
