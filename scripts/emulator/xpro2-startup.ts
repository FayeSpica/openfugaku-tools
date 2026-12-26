// node scripts/emulator/xpro2-startup.ts FWUP0008.DAT [--check]
// The research plan describes stock RAM before any SD or FujiMods edits.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import body from '../../catalog/bodies/xpro2/body.json' with { type: 'json' };
import firmware from '../../catalog/firmware/xpro2/5.11/firmware.json' with { type: 'json' };
import flash from '../../catalog/firmware/xpro2/5.11/flash.generated.json' with { type: 'json' };
import soc from '../../catalog/soc/xpp/soc.json' with { type: 'json' };
import plan from '../../research/xpro2/data/resident-plan.json' with { type: 'json' };

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function invertedUpdate(path: string): Buffer {
  const data = readFileSync(path);
  assert.equal(data.length, firmware.update.size, 'expected the X-Pro2 5.11 update');
  assert.equal(digest(data), firmware.update.sha256, 'X-Pro2 5.11 update identity mismatch');
  for (let i = 0; i < data.length; i++) data[i] ^= flash.update_image.xor;
  return data;
}

// Decode the two hash-bound method-4 sections into their final RAM windows.
// Matches can overlap, so each byte sees the bytes just written.
function method4(source: Buffer, output: Buffer): void {
  assert.equal(source.readUInt32LE(0), output.length);
  const end = source.readUInt32LE(4);
  assert.ok(end >= 20 && end <= source.length);
  assert.equal(source.readUInt32LE(16), 4);
  let written = 0;
  for (let i = 20; i < end;) {
    const tag = source[i++];
    if (tag < 128) {
      assert.ok(tag > 0 && i + tag <= end && written + tag <= output.length);
      source.copy(output, written, i, i + tag);
      written += tag;
      i += tag;
    } else {
      assert.ok(i < end);
      const next = source[i++];
      const distance = ((tag & 127) << 4) | (next >> 4);
      const length = next & 15;
      assert.ok(
        distance > 0 && distance <= written && length > 0 && written + length <= output.length,
      );
      for (let j = 0; j < length; j++, written++) output[written] = output[written - distance];
    }
  }
  assert.equal(written, output.length);
}

function resident(update: Buffer): Buffer {
  const ram = Buffer.alloc(plan.size);
  for (const { address, source, name } of plan.regions) {
    const input = update.subarray(source.dat_offset, source.dat_offset + source.size);
    const output = ram.subarray(address, address + source.decoded_size);
    assert.equal(input.length, source.size);
    assert.equal(output.length, source.decoded_size);
    if (source.compression === 'method4') method4(input, output);
    else {
      assert.equal(source.compression, 'raw');
      assert.equal(input.length, output.length);
      input.copy(output);
    }
    assert.equal(digest(output), source.sha256, name);
  }
  assert.equal(digest(ram), plan.stock_sha256);
  return ram;
}

export function stockImage(updatePath: string): Buffer {
  return resident(invertedUpdate(updatePath));
}

function startup(update: Buffer, ram: Buffer) {
  const { address, size, fill, words } = body.hardware.reset_inputs.loader_handoff;
  const block = Buffer.alloc(size, fill);
  for (const word of words) block.writeUInt32LE(word.value, word.offset);
  // The loader at 0x618..0x698 obtains the entry words at +0xc from
  // sections 0 and 5. At 0x168..0x17c it enters section 0 with R0 set to
  // section 5's entry and R1 pointing to the declared boot information.
  function entry(name: string): number {
    const region = plan.regions.find((r) => r.name === name);
    assert.ok(region);
    const pc = ram.readUInt32LE(region.address + 12);
    assert.ok(pc >= region.address && pc < region.address + region.source.decoded_size);
    return pc;
  }
  assert.equal(ram.readUInt32LE(0x398), address);
  const nor = update.subarray(flash.update_image.dat_offset);
  return {
    $schema: 'https://fujimod.com/schemas/application-startup.generated.schema.json',
    schema: 1,
    id: firmware.id + '-application-startup',
    firmware_id: firmware.id,
    firmware_sha256: firmware.update.sha256,
    kind: body.soc_id,
    cores: soc.processors.length,
    registers: [
      ['Pc', entry('section-0')],
      ['Pstate', 0xd3],
      [{ Arm32: { R: 0 } }, entry('section-5')],
      [{ Arm32: { R: 1 } }, address],
    ],
    images: plan.regions
      .filter((r) => r.name !== 'loader')
      .map(({ address, source }) => ({
        address,
        size: source.decoded_size,
        sha256: source.sha256,
        dat_offset: source.dat_offset,
        encoding: source.compression,
      })),
    loader_handoff: {
      address,
      size,
      fill,
      words: words.map(({ offset, value }) => ({ offset, value })),
      sha256: digest(block),
    },
    flash: { dat_offset: flash.update_image.dat_offset, size: nor.length, sha256: digest(nor) },
  };
}

// The mode setter dispatches system mode 1 to the case that requests UI
// mode 3. The transition copies the pending byte to the UI byte and clears
// it. The menu getter reads a separate byte. These are host observations.
function readiness(ram: Buffer) {
  const word = (address: number) => ({ address, bytes: 1 });
  function witness(address: number, size: number) {
    return { address, size, sha256: digest(ram.subarray(address, address + size)) };
  }
  assert.equal(ram.readUInt32LE(0xabc9c0), 0xabca0c);
  assert.equal(ram.readUInt32LE(0xabca28), 0x03a01003); // moveq r1, #3
  assert.equal(ram.readUInt32LE(0xa52068), 0xe5d3083c); // ldrb r0, [r3, #0x83c]
  const state = 0x109ce20;
  return {
    $schema: 'https://fujimod.com/schemas/rec-readiness.generated.schema.json',
    schema: 1,
    id: firmware.id + '-rec-readiness',
    firmware_id: firmware.id,
    firmware_sha256: firmware.update.sha256,
    ui_mode: word(state + 0xb19c),
    pending_mode: word(state + 0xb19f),
    system_mode: word(state + 0xb1a1),
    menu_active: word(0x1003980 + 0x83c),
    rec_ui_mode: 3,
    rec_system_mode: 1,
    settle_milliseconds: 0,
    identity_checks: [witness(0xabc998, 156), witness(0xabb600, 64), witness(0xa52058, 32)],
  };
}

if (import.meta.main) {
  const [, , path, flag] = process.argv;
  assert.ok(path && (!flag || flag === '--check'), 'expected FWUP0008.DAT [--check]');
  const update = invertedUpdate(path);
  const ram = resident(update);
  const directory = new URL('../../catalog/firmware/xpro2/5.11/', import.meta.url);
  const records = { 'application-startup': startup(update, ram), 'rec-readiness': readiness(ram) };
  for (const [name, record] of Object.entries(records)) {
    const output = new URL(name + '.generated.json', directory);
    const text = JSON.stringify(record, null, 2) + '\n';
    if (flag) assert.equal(readFileSync(output, 'utf8'), text);
    else writeFileSync(output, text);
  }
}
