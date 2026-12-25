import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactOutput } from './redact.ts';

/** What reaches the file when a program writes the output in pieces of this size. */
async function saved(output: Buffer | string, size = 65_536): Promise<Buffer> {
  const bytes = Buffer.from(output);
  async function* pieces() {
    for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of redactOutput(pieces())) {
    assert.ok(chunk.byteLength <= 65_536, 'the artifact store takes chunks of 64 KiB at most');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const TOKEN = 'sk-fixture0123456789abcdef';
const PEM = [
  '-----BEGIN PRIVATE KEY-----',
  ...Array.from({ length: 30 }, (_, line) => `fixturekey${line}${'A'.repeat(50)}`),
  '-----END PRIVATE KEY-----',
].join('\n');
const lines = (bytes: number) => 'ok 12 - renders the page\n'.repeat(Math.ceil(bytes / 25));

test('saved output with no secret keeps every byte', async () => {
  const bytes = Buffer.concat([
    Buffer.from(
      '\u001b[33mwarning\u001b[0m \u0007one\r\ntwo\rthree \ufeffand \u{1f469}\u200d\u{1f4bb}\n',
    ),
    Buffer.from([0xff, 0xfe, 0, 0x80, 10]),
    Buffer.from(lines(300_000)),
    Buffer.from('\u{1f600}'.repeat(60_000)),
  ]);
  assert.ok((await saved(bytes)).equals(bytes));
  assert.ok((await saved(bytes, 1000)).equals(bytes));
  assert.equal((await saved('')).length, 0);
});

test('saved output holds no secret, wherever the pieces and the cuts fall', async () => {
  // The first cut of a long output falls near byte 65,536.
  for (let at = 65_536 - 40; at <= 65_536 + 4; at += 3)
    for (const [pad, after] of [
      [`${'x'.repeat(at - 1)}\n`, `\n${lines(100_000)}`],
      [`${'x '.repeat(at >> 1)}`, ` ${'y '.repeat(60_000)}`],
    ]) {
      const text = (await saved(`${pad}${TOKEN}${after}`)).toString('utf8');
      assert.ok(!text.includes('fixture'), `at ${at}`);
      assert.equal(text, `${pad}[redacted]${after}`);
    }
  for (const size of [1, 7, 64])
    assert.equal(
      (await saved(`one\npassword: hunter2\n${PEM}\ntwo\n`, size)).toString('utf8'),
      'one\npassword: [redacted]\n[redacted]\ntwo\n',
    );
  const key = (await saved(`${lines(64_800)}${PEM}\n${lines(100_000)}`)).toString('utf8');
  assert.equal(key, `${lines(64_800)}[redacted]\n${lines(100_000)}`);
});

test('a secret in colour goes, and only its own line loses its colours', async () => {
  const text =
    "\u001b[32mfine\u001b[0m\npassword: \u001b[32m'hunter2'\u001b[39m\n\u001b[31mbad\u001b[0m\n";
  assert.equal(
    (await saved(text)).toString('utf8'),
    '\u001b[32mfine\u001b[0m\npassword: [redacted]\n\u001b[31mbad\u001b[0m\n',
  );
});

test('a private key that never ends hides a bounded part of the output', async () => {
  const text = (await saved(`start\n-----BEGIN PRIVATE KEY-----\n${lines(400_000)}end\n`)).toString(
    'utf8',
  );
  assert.ok(text.startsWith('start\n[redacted]'));
  assert.ok(text.endsWith('renders the page\nend\n'));
  assert.ok(text.length > 300_000);
});
