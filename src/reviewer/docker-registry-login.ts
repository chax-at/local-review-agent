import { execFileSync } from 'child_process';
import LogSink from '@chax-at/log-sink';
import { TraceTags } from '../log/tags';
import type { DefaultConfig } from '../safe-config';

/**
 * Runs `docker login` once, so the daemon can pull a repo's `dockerImage` from a
 * private registry. No config does nothing; a partial config or a failed login only logs.
 */
export function loginToDockerRegistry(registry: DefaultConfig['DockerRegistry']): void {
  const host = registry.Host.trim();
  const username = registry.Username.trim();
  const hasPassword = registry.Password.trim() !== '';
  if (!host && !username && !hasPassword) return;
  if (!host || !username || !hasPassword) {
    LogSink.warn(
      'Docker registry login skipped: DOCKER_REGISTRY_HOST, DOCKER_REGISTRY_USERNAME and DOCKER_REGISTRY_PASSWORD must all be set.',
      TraceTags.PI,
    );
    return;
  }

  try {
    // The password goes in on stdin: argv is visible to every process in the container.
    execFileSync('docker', ['login', host, '--username', username, '--password-stdin'], {
      input: registry.Password,
      stdio: 'pipe',
    });
    LogSink.info(`Logged in to Docker registry ${host} as ${username}`, TraceTags.PI);
  } catch (err) {
    const stderr = (err as { stderr?: Buffer | string }).stderr?.toString().trim();
    const reason = stderr || (err instanceof Error ? err.message : String(err));
    LogSink.error(
      `Docker registry login to ${host} as ${username} failed: ${reason}. Images from this registry cannot be pulled.`,
      TraceTags.PI,
    );
  }
}
