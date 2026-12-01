import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRunDockerScript } from '../../src/reviewer/pi.service';

const messageUpdate =
  '{"type":"message_update","usage":{"input":100,"output":1},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"so far"}}';
const messageEnd = '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"{}"}]}}';

describe('the container wrapper script', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-run-docker-'));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  /**
   * Runs the wrapper with a run.sh that prints `lines`, runs `extra` and exits with `exitCode`, as the container
   * would.
   */
  const runWrapper = (lines: string[], exitCode: number, extra = ''): { status: number | null; log: Buffer } => {
    fs.writeFileSync(
      path.join(workspace, 'lines.txt'),
      Buffer.concat(lines.map((l) => Buffer.from(`${l}\n`, 'latin1'))),
    );
    fs.writeFileSync(
      path.join(workspace, 'run.sh'),
      `cat ${workspace}/lines.txt\necho "on stderr" >&2\n${extra}\nexit ${exitCode}\n`,
    );
    fs.writeFileSync(path.join(workspace, 'run-docker.sh'), buildRunDockerScript(workspace, 'lgr-pi-out.log'));

    const run = spawnSync('sh', [path.join(workspace, 'run-docker.sh')]);
    return { status: run.status, log: fs.readFileSync(path.join(workspace, 'lgr-pi-out.log')) };
  };

  it('drops the message_update events and keeps every other line, stderr included', () => {
    const { status, log } = runWrapper(
      ['Warning: Model "m" not found', messageUpdate, messageUpdate, messageEnd, '===LGR_CHUNK_SEPARATOR==='],
      0,
    );

    expect(status).toBe(0);
    expect(log.toString('utf-8').split('\n').filter(Boolean).sort()).toEqual(
      ['Warning: Model "m" not found', messageEnd, '===LGR_CHUNK_SEPARATOR===', 'on stderr'].sort(),
    );
  });

  it('keeps a line with bytes that are not valid UTF-8', () => {
    const { log } = runWrapper(['before \xff\xfe after', messageUpdate], 0);

    expect(log.includes(Buffer.from('before \xff\xfe after', 'latin1'))).toBe(true);
    expect(log.toString('latin1')).not.toContain('message_update');
  });

  it('exits with the exit code of run.sh', () => {
    expect(runWrapper([messageEnd], 3).status).toBe(3);
  });

  it('exits with 0 when run.sh prints nothing but message_update events', () => {
    expect(runWrapper([messageUpdate], 0).status).toBe(0);
  });

  it('ends with run.sh, also when a background process of run.sh still holds its output', () => {
    const started = Date.now();

    const { status, log } = runWrapper([messageEnd], 0, 'sleep 3 &');

    expect(status).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(log.toString('utf-8')).toContain(messageEnd);
  });
});
