/**
 * A stand-in for Claude Code in the real-core tests: the core finds it through
 * CLAUDE_BIN (see `installAgent` in test-core.ts). No account, no network.
 * It passes the core's checks (version, every restriction option in the help)
 * and answers a message in pieces. Words in the message choose the reply:
 * `slow` (goes on until it is stopped), `crash`, `tools` (says it has a tool:
 * the core must end it). One line per run goes to FAKE_AGENT_LOG; the message
 * is never repeated there.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const OPTIONS = [
  '--restricted', '--tools', '--strict-mcp-config', '--disable-slash-commands', '--setting-sources', '--permission-mode',
  '--permission-prompts', '--no-chrome', '--system-prompt', '--output-format', '--include-partial-messages', '--verbose', '--resume',
];
/** Only there when the app offers its look actions; a core with looks wants them in the help. */
const ACTIONS = ['--input-format', '--mcp-config', '--allowedTools'];
const args = process.argv.slice(2);
const old = process.env.FAKE_AGENT_OLD === '1';
if (process.env.FAKE_AGENT_LOG) {
  appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ args, cwd: process.cwd(), pid: process.pid }) + '\n');
}

if (args[0] === '--version') {
  console.log(`${old ? '1.0.3' : '2.1.0'} (Claude Code)`);
} else if (args[0] === '--help') {
  console.log(['Usage: claude [options]', '', 'Options:', ...[...OPTIONS, ...ACTIONS].filter((o) => !old || o !== '--restricted').map((o) => `  ${o}`)].join('\n'));
} else if (args[0] === 'purge' && args[1] === '--yes' && args.length === 3) {
  console.log('Purged.');
} else if (args[0] === '-p') {
  await reply();
} else {
  console.error('fake agent: unsupported arguments');
  process.exit(2);
}

async function reply() {
  const missing = OPTIONS.filter((o) => o !== '--resume' && !args.includes(o));
  if (missing.length) {
    console.error(`fake agent: started without ${missing.join(' ')}`);
    process.exit(2);
  }
  // With look actions the message is one JSON line and stdin stays open. This agent never asks for one.
  const offered = args.includes('--input-format');
  const message = offered ? JSON.parse(await firstLine()).message.content : readFileSync(0, 'utf8');
  const own = offered ? args[args.indexOf('--allowedTools') + 1].split(',') : [];
  const says = (word) => message.toLowerCase().includes(word);
  const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
  const session_id = resumed ?? `fake-${process.pid}-${Date.now()}`;
  const emit = (line) => process.stdout.write(JSON.stringify({ ...line, session_id }) + '\n');
  let result = '';
  const say = (text) => {
    result += text;
    emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
  };

  emit({ type: 'system', subtype: 'init', tools: says('tools') ? [...own, 'Bash'] : own, mcp_servers: offered ? [{ name: 'lt', status: 'connected' }] : [] });
  if (says('tools')) await sleep(5_000); // the core ends it here
  say(resumed ? 'Still the same chat. ' : 'A new chat. ');
  if (says('crash')) {
    await sleep(300);
    process.exit(3);
  }
  if (says('slow')) {
    for (let i = 1; i <= 300; i++) {
      await sleep(200);
      say(`${i}, `);
    }
  }
  for (const piece of ['Your message ', `has ${message.length} characters. `, 'This reply ', 'came in ', 'pieces.']) {
    await sleep(250);
    say(piece);
  }
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: result }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result });
  if (offered) process.stdin.destroy();
}

async function firstLine() {
  for await (const line of createInterface({ input: process.stdin })) return line;
  return '';
}
