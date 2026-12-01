import { describe, it, expect, vi, beforeEach } from 'vitest';
import LogSink from '@chax-at/log-sink';

vi.mock('child_process', () => ({ execFileSync: vi.fn() }));

import { execFileSync } from 'child_process';
import { loginToDockerRegistry } from '../../src/reviewer/docker-registry-login';

const mockExec = vi.mocked(execFileSync);
const REGISTRY = { Host: 'oci.example.com', Username: 'bot', Password: 's3cret' };

describe('loginToDockerRegistry', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockExec.mockReset();
    vi.spyOn(LogSink, 'info').mockImplementation(() => undefined);
    warn = vi.spyOn(LogSink, 'warn').mockImplementation(() => undefined);
    error = vi.spyOn(LogSink, 'error').mockImplementation(() => undefined);
  });

  it('does nothing when no registry is configured', () => {
    loginToDockerRegistry({ Host: '', Username: '', Password: '' });
    expect(mockExec).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns and skips the login when the config is partial', () => {
    loginToDockerRegistry({ ...REGISTRY, Password: ' ' });
    expect(mockExec).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('must all be set'), expect.anything());
  });

  it('runs docker login with the trimmed host and user and the password on stdin, never in the argv', () => {
    loginToDockerRegistry({ ...REGISTRY, Host: ' oci.example.com ', Username: ' bot ' });
    expect(mockExec).toHaveBeenCalledTimes(1);
    const [binary, args, options] = mockExec.mock.calls[0];
    expect(binary).toBe('docker');
    expect(args).toEqual(['login', 'oci.example.com', '--username', 'bot', '--password-stdin']);
    expect(options).toMatchObject({ input: 's3cret' });
  });

  it('logs the docker stderr and does not throw when the login fails', () => {
    mockExec.mockImplementation(() => {
      throw Object.assign(new Error('Command failed'), { stderr: Buffer.from('unauthorized: bad credentials\n') });
    });
    expect(() => loginToDockerRegistry(REGISTRY)).not.toThrow();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('oci.example.com as bot failed: unauthorized: bad credentials.'),
      expect.anything(),
    );
  });

  it('logs the error message when docker gives no stderr (docker missing)', () => {
    mockExec.mockImplementation(() => {
      throw new Error('spawnSync docker ENOENT');
    });
    loginToDockerRegistry(REGISTRY);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('failed: spawnSync docker ENOENT.'), expect.anything());
  });
});
