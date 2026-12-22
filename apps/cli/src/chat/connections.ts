import { parseArgs } from 'node:util';
import {
  AddConnectionPayloadSchema,
  accountName,
  apiKeySignInBlock,
  CLI_EXIT,
  CONNECTION_COPY,
  type CommandResult,
  type Connection,
  ConnectionAddedSchema,
  type ConnectionsRead,
  ConnectionsReadSchema,
  GoogleApiKeySchema,
} from '@crewkite/contracts';
import { familyName } from '../../../desktop/src/renderer/family-name.ts';
import {
  connectionAttention,
  connectionName,
  isApiConnection,
  observedModeText,
} from '../../../desktop/src/renderer/settings/connection-view.ts';
import {
  apiBudgetState,
  budgetDollars,
  budgetLine,
  capBudgetState,
  parseDollars,
  spendText,
} from '../../../desktop/src/renderer/usage-presentation.ts';
import { crewkiteHome } from '../settings.ts';
import { applied, type ChatClient } from './client.ts';
import {
  type Connect,
  connectionIdArg,
  failure,
  findConnection,
  type Io,
  jsonLine,
  resultLine,
  terminalText,
  UsageError,
} from './scripting.ts';

// A connection runs a turn only where `crewkite thread use-api` or the desktop's Crew tab assigned it.

export const connectionsHelp = `Usage: crewkite connections [--json] [--home path]
       crewkite connections add <openai|anthropic|google> [--label text] [--json] [--home path]
       crewkite connections add --subscription <openai|anthropic> [--label text] --confirm [--json] [--home path]
       crewkite connections check <connection-id> [--json] [--home path]
       crewkite connections keep <connection-id> on|off [--json] [--home path]
       crewkite connections disconnect <connection-id> [--json] [--home path]
       crewkite connections forget <connection-id> --confirm [--json] [--home path]
       crewkite connections budget <connection-id> [<dollars>|off] [--json] [--home path]
       crewkite connections cap [<dollars>|off] [--json] [--home path]

API rates and quotas depend on your project. Each provider runs on your
subscription unless you assign a connection to a thread or a role with crewkite thread use-api.
For Google, use your own free or paid project where permitted. Professional use, age
18 or older, supported regions only. The packaged Mac app saves the key in Keychain. The block calls
connections authorize <connection-id> --confirm with the key on stdin. It checks model access
without a prompt. Google sets the project rates and quota. Text only, default effort.
For OpenAI and Anthropic, add prints the sign-in line for the connection's own client profile. Run it in your terminal,
then run check. The OpenAI block asks for the API key there and does not show it. The
Anthropic line opens the Console login. check asks the client which mode it is signed in
with, which takes up to 30 seconds, and makes the connection ready when it reports API billing.
disconnect keeps the connection and its assignments, and turns on it are refused until check
connects it again. forget removes it and its assignments and signs out its own profile. Exit
status: 0 done, 1 failed, 2 nothing was done.

add --subscription adds a second subscription account for that provider, with its own client
profile. It is billed, capped and metered on its own, and a limit on one account never moves work
to the other. Without --confirm it only says what it would do. Run the sign-in line it prints in
your terminal, then run check. Assign the account to a thread with crewkite thread use-account.

budget prints an API connection's monthly budget and what it spent this month, or sets the
budget in US dollars, such as 50 or 12.50. off clears it. cap does the same for one cap over
every API connection together. A month is the calendar month in this computer's time zone. At
the budget or the cap the next turn on that connection is refused before it is sent, a running
turn finishes, and nothing moves to another provider on its own. With --json, a read prints the
ReadConnections result line, whose data.budgets holds the month, the budgets and the spend.
`;

/** Joins sentences that may or may not end with a period. */
export const sentences = (parts: (string | null | false)[]) =>
  `${parts
    .filter((part): part is string => Boolean(part))
    .map((part) => part.replace(/\.$/, ''))
    .join('. ')}.`;

/** A second subscription account is named the way the app names it, and says it is a preview. */
const isSecondAccount = (connection: Connection) => connection.billingMode === 'subscription';

/** How the list, add, check and forget lines name a connection. */
const accountLabel = (connection: Connection) =>
  isSecondAccount(connection)
    ? `${accountName(familyName(connection.family), 2)} (${CONNECTION_COPY.preview})`
    : connectionName(connection);

function secondAccountStatus(connection: Connection) {
  if (connection.readiness === 'disconnected') return 'Disconnected';
  if (connection.observedMode === null) return 'Sign-in not confirmed';
  if (connection.observedMode !== 'subscription' || connection.readiness !== 'ready')
    return CONNECTION_COPY.accountSignInChanged;
  return `Ready, ${observedModeText('subscription')}`;
}

/** Each API connection and second account in two lines, and its sign-in line while it needs one. */
export function connectionsText(read: ConnectionsRead, home?: string): string {
  return read.connections
    .filter((connection) => isApiConnection(connection) || isSecondAccount(connection))
    .map((connection) => {
      const line =
        connection.backend === 'google-api' && home
          ? connection.proofGeneration > 0
            ? `crewkite connections check ${connection.connectionId} --home '${home.replaceAll("'", "'\\''")}'`
            : googleBlock(connection.connectionId, home)
          : read.loginLines.find((row) => row.connectionId === connection.connectionId)?.line;
      const second = isSecondAccount(connection);
      const spend = read.spend.find((row) => row.connectionId === connection.connectionId);
      const status = second
        ? secondAccountStatus(connection)
        : (connectionAttention(connection) ??
          (connection.backend === 'google-api'
            ? 'Ready, Google API, billing tier unknown'
            : `Ready, ${observedModeText('api')}`));
      return [
        `${connection.connectionId}  ${accountLabel(connection)}`,
        `  ${sentences([
          status,
          `Keep connected ${connection.keepConnected ? 'on' : 'off'}`,
          second ? null : spendText(spend?.spend ?? null),
        ])}`,
        ...(read.budgets && isApiConnection(connection)
          ? [`  ${budgetLine(apiBudgetState(read, connection.connectionId))}`]
          : []),
        // The OpenAI sign-in is a block of several lines, so each one is indented under the label.
        ...((connection.readiness === 'needs-attention' ||
          (connection.backend === 'google-api' && connection.readiness === 'disconnected')) &&
        line
          ? ['  Sign in:', ...line.split('\n').map((row) => `    ${row}`)]
          : []),
      ].join('\n');
    })
    .map((text) => `${terminalText(text)}\n`)
    .join('');
}

// Invoke the exact CLI that printed the block, even when another version is on PATH.
function googleBlock(id: string, home: string) {
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const cli = [process.execPath, process.argv[1], home];
  if (cli.some((path) => !path || /\p{Cc}/u.test(path)))
    throw new UsageError('Use a CLI and home path without control characters.');
  return apiKeySignInBlock(
    [
      'Use your own Google project for professional work in a supported region. Age 18+.',
      'Free or paid where permitted. Paid service required in the EEA, Switzerland and UK.',
      'Assigned turns send instructions, messages and thread context to Google.',
      'Google may review unpaid requests and replies to improve its models.',
      'Keep personal, sensitive and confidential data out of unpaid requests.',
      'Check your project tier. Rates and quotas apply. CrewKite estimates at paid rates.',
      'By continuing you agree to https://aistudio.google.com/docs/terms',
      'Google API key (hidden, saved in Mac Keychain)',
    ].join('\n'),
    [
      quote(process.execPath),
      quote(process.argv[1] ?? ''),
      'connections authorize',
      id,
      '--confirm --home',
      quote(home),
    ].join(' '),
  );
}

export async function runConnectionsCommand(
  args: string[],
  io: Io,
  connect: Connect,
): Promise<number> {
  let client: ChatClient | undefined;
  let json = args.includes('--json');
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        home: { type: 'string' },
        label: { type: 'string' },
        subscription: { type: 'string' },
        confirm: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    json = values.json === true;
    const [action = 'list', first, second, ...extra] = positionals;
    if (values.help) {
      await io.out(connectionsHelp);
      return 0;
    }
    if (
      extra.length > 0 ||
      (action !== 'keep' && action !== 'budget' && second !== undefined) ||
      (action === 'list' && first !== undefined)
    )
      throw new UsageError(
        action === 'add' ? 'Quote a label that has spaces.' : 'Too many arguments.',
      );
    // Arguments are checked here, so a mistake never reaches the controller.
    let added: {
      family: 'openai' | 'anthropic' | 'google';
      label?: string;
      billingMode: 'subscription' | 'api';
    } | null = null;
    if (action === 'add') {
      const subscription = values.subscription !== undefined;
      if (subscription && first !== undefined)
        throw new UsageError('Give the provider once, after --subscription.');
      const parsed = AddConnectionPayloadSchema.safeParse({
        family: subscription ? values.subscription : first,
        billingMode: subscription ? 'subscription' : 'api',
        ...(values.label === undefined ? {} : { label: values.label.trim() }),
      });
      if (!parsed.success)
        throw new UsageError(
          'Give openai or anthropic, or google for API billing only. A label takes up to 60 characters on one line.',
        );
      added = parsed.data;
      if (subscription && !values.confirm)
        throw new UsageError(
          `This adds a second ${added.family === 'openai' ? 'OpenAI' : 'Anthropic'} subscription account with its own sign-in folder. It is billed and capped on its own, Two paid accounts on one device carry the risk the provider's terms set. Run it again with --confirm to add it.`,
        );
    } else if (['authorize', 'check', 'keep', 'disconnect', 'forget', 'budget'].includes(action))
      connectionIdArg(first);
    else if (action !== 'list' && action !== 'cap')
      throw new UsageError(`Unknown connections command: ${action}.`);
    // A budget or a cap in dollars, off to clear it, or undefined to read it.
    const amount = action === 'budget' ? second : action === 'cap' ? first : undefined;
    const usdMicros = amount === undefined || amount === 'off' ? null : parseDollars(amount);
    if (amount !== undefined && amount !== 'off' && usdMicros === null)
      throw new UsageError('Give an amount above zero in dollars, such as 50 or 12.50, or off.');
    if (action === 'keep' && second !== 'on' && second !== 'off')
      throw new UsageError('Give on or off after the connection ID.');
    if (action === 'authorize' && (!values.confirm || process.stdin.isTTY))
      throw new UsageError(
        'Review the Google API terms and use the printed block with your own project key.',
      );
    const home = crewkiteHome(values.home);
    client = await connect(home);
    const report = async (command: string, result: CommandResult, done: string) => {
      if (json) await io.out(jsonLine(resultLine(command, result, null)));
      if (!applied(result)) {
        if (!json) io.err(`${result.next ?? result.reason ?? 'The controller refused.'}\n`);
        return CLI_EXIT.notDone;
      }
      if (!json && done) await io.out(`${done}\n`);
      return 0;
    };
    const id = first as string;
    // A budget or cap read prints its line, or with --json the read it came from, which carries
    // the budgets.
    const readBudget = async (read: ConnectionsRead, line: string) => {
      if (json)
        await io.out(
          jsonLine(
            resultLine(
              'ReadConnections',
              { outcome: 'applied', data: { kind: 'connections', ...read } },
              null,
            ),
          ),
        );
      else await io.out(`${terminalText(line)}\n`);
      return 0;
    };
    switch (action) {
      case 'list': {
        const result = await client.send('ReadConnections', {});
        if (json || !applied(result)) return await report('ReadConnections', result, '');
        const { kind: _kind, ...rest } = (result.data ?? {}) as Record<string, unknown>;
        const text = connectionsText(ConnectionsReadSchema.parse(rest), home);
        if (text) await io.out(text);
        else
          io.err(
            'No API connections or second accounts. Add one with crewkite connections add openai.\n',
          );
        return 0;
      }
      case 'add': {
        const result = await client.send('AddConnection', added);
        if (json || !applied(result)) return await report('AddConnection', result, '');
        const { kind: _kind, ...rest } = (result.data ?? {}) as Record<string, unknown>;
        const { connection, loginLine } = ConnectionAddedSchema.parse(rest);
        if (connection.backend === 'google-api') {
          io.err(
            'Run this block in a private terminal with shell tracing off. Forget removes the key from Keychain.\n',
          );
          await io.out(`${googleBlock(connection.connectionId, home)}\n`);
          return 0;
        }
        // The OpenAI block asks for the key in the terminal with echo off.
        const key =
          connection.family === 'openai' && connection.billingMode === 'api'
            ? ' Enter your API key when it asks.'
            : '';
        io.err(
          `Added ${connection.connectionId}, ${terminalText(accountLabel(connection))}. Run this in your terminal, then run crewkite connections check ${connection.connectionId}.${key}\n`,
        );
        await io.out(`${terminalText(loginLine)}\n`);
        return 0;
      }
      case 'authorize': {
        const { connection } = await findConnection(client, id);
        if (connection.backend !== 'google-api')
          throw new UsageError('Choose a Google API connection.');
        let input = '';
        for await (const chunk of process.stdin) {
          input += chunk;
          if (input.length > 258) throw new UsageError('Invalid key input.');
        }
        const parsed = GoogleApiKeySchema.safeParse(input.replace(/\r?\n$/, ''));
        if (!parsed.success) throw new UsageError('Invalid key input.');
        const result = await client.send('SupplyGoogleApiKey', {
          connectionId: id,
          apiKey: parsed.data,
          consent: 'project-terms',
        });
        return await report(
          'SupplyGoogleApiKey',
          result,
          result.next ?? 'Google API model access confirmed. Billing tier unknown.',
        );
      }
      case 'check': {
        const { connection } = await findConnection(client, id);
        const google = connection.backend === 'google-api';
        if (!json)
          io.err(
            google
              ? 'Checking Google model access.\n'
              : 'Asking the client which mode it is signed in with. This takes up to 30 s.\n',
          );
        const result = await client.send('ProveConnection', { connectionId: id });
        return await report(
          'ProveConnection',
          result,
          google
            ? 'Google API model access confirmed. Billing tier unknown.'
            : isSecondAccount(connection)
              ? 'Ready.'
              : `Ready. The client reports ${observedModeText('api')}.`,
        );
      }
      case 'keep': {
        const result = await client.send('SetKeepConnected', {
          connectionId: id,
          keepConnected: second === 'on',
        });
        return await report('SetKeepConnected', result, `Keep connected ${second}.`);
      }
      case 'budget': {
        const { read, connection } = await findConnection(client, id);
        const name = terminalText(accountLabel(connection));
        if (!isApiConnection(connection))
          throw new UsageError(`${name} is not an API connection. Its provider caps it.`);
        if (amount === undefined)
          return await readBudget(read, `${name}: ${budgetLine(apiBudgetState(read, id))}`);
        const result = await client.send('SetApiBudget', { connectionId: id, usdMicros });
        return await report(
          'SetApiBudget',
          result,
          usdMicros === null
            ? `${name} has no budget.`
            : `${name} has a monthly budget of ${budgetDollars(usdMicros)}.`,
        );
      }
      case 'cap': {
        if (amount === undefined) {
          const read = await client.readConnections();
          return await readBudget(
            read,
            `API connections: ${budgetLine(capBudgetState(read), 'cap')}`,
          );
        }
        const result = await client.send('SetApiBudgetCap', { usdMicros });
        return await report(
          'SetApiBudgetCap',
          result,
          usdMicros === null
            ? 'API connections have no cap.'
            : `API connections have a monthly cap of ${budgetDollars(usdMicros)}.`,
        );
      }
      case 'disconnect': {
        const result = await client.send('DisconnectConnection', { connectionId: id });
        return await report(
          'DisconnectConnection',
          result,
          `Disconnected. Run crewkite connections for sign-in instructions.`,
        );
      }
      default: {
        const { connection } = await findConnection(client, id);
        const name = terminalText(accountLabel(connection));
        if (!values.confirm)
          throw new UsageError(
            `This removes ${name}, and threads and roles set to use it go back to ${isSecondAccount(connection) ? 'the first account' : 'the subscription'}. Its own profile is signed out. Run it again with --confirm to forget it.`,
          );
        const result = await client.send('ForgetConnection', { connectionId: id });
        return await report('ForgetConnection', result, `Forgot ${name}.`);
      }
    }
  } catch (error) {
    return failure(error, io, json);
  } finally {
    client?.transport.close();
  }
}
