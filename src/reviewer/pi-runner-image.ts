import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import LogSink from '@chax-at/log-sink';
import { TraceTags } from '../log/tags';

const IMAGE_NAME = 'lgr-pi-runner';
const DERIVED_IMAGE_NAME = 'lgr-pi-runner-derived';
const DEFAULT_BASE_IMAGE = 'node:lts-slim';
const DOCKERFILE_PATH = path.join('tools', 'pi-runner.Dockerfile');
const DOCKERFILE_CONTEXT = 'tools';
/**
 * pi version (package @earendil-works/pi-coding-agent, installed by
 * tools/pi-runner.Dockerfile) of every runner image. Pinned, not the latest
 * release: a new pi can change the CLI (1.x renamed the Azure provider ID), so
 * an update needs a test run first. Newer releases:
 * `npm view @earendil-works/pi-coding-agent version`. The default image tag has
 * no Dockerfile hash, so a Dockerfile change reaches that image only with the
 * next change of this version.
 */
export const PI_VERSION = '1.7.0';

export interface IBuildPiRunnerImageArgsOptions {
  /** Base image to derive from. Defaults to node:lts-slim (the standard runner). */
  baseImage?: string;
  /** Single tag to apply when building a derived image. Required when baseImage is set. */
  tag?: string;
}

/**
 * Build the docker-build argv (excluding the `docker` binary itself) for the
 * pi-runner image for a given pi version.
 *
 * Without options: builds the default `lgr-pi-runner:<version>` (and `:latest`)
 * image FROM node:lts-slim.
 *
 * With `{ baseImage, tag }`: builds a derived image from the given base, tagged
 * with the provided tag and a `BASE_IMAGE` build-arg passed to the Dockerfile.
 *
 * Pure function — exported separately so it can be unit-tested without
 * spawning Docker.
 */
export function buildPiRunnerImageArgs(version: string, options?: IBuildPiRunnerImageArgsOptions): string[] {
  if (options?.baseImage && options.tag) {
    return [
      'build',
      '-t',
      options.tag,
      '--build-arg',
      `PI_AGENT_VERSION=${version}`,
      '--build-arg',
      `BASE_IMAGE=${options.baseImage}`,
      '-f',
      DOCKERFILE_PATH,
      DOCKERFILE_CONTEXT,
    ];
  }
  return [
    'build',
    '-t',
    `${IMAGE_NAME}:${version}`,
    '-t',
    `${IMAGE_NAME}:latest`,
    '--build-arg',
    `PI_AGENT_VERSION=${version}`,
    '-f',
    DOCKERFILE_PATH,
    DOCKERFILE_CONTEXT,
  ];
}

/**
 * Deterministic local tag for a derived runner image: hash(base + Dockerfile) + pi version.
 * The version suffix invalidates the cache when PI_VERSION changes, the
 * Dockerfile in the hash when the build recipe changes.
 *
 * Pure — does not touch Docker.
 */
export function derivedTagForBase(baseImage: string, piVersion: string, dockerfile: string): string {
  const hash = createHash('sha256').update(baseImage).update('\0').update(dockerfile).digest('hex').slice(0, 12);
  return `${DERIVED_IMAGE_NAME}:${hash}-${piVersion}`;
}

function imageExists(tag: string): boolean {
  let out: string;
  try {
    out = execFileSync('docker', ['images', '-q', tag], { encoding: 'utf-8' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to query Docker images. Is Docker installed and running?\n` + `Error: ${msg}`);
  }
  return out.trim().length > 0;
}

/**
 * Ensure a `lgr-pi-runner:<PI_VERSION>` (and `:latest`) Docker image is built.
 *
 * Reuses the existing image when a tag for {@link PI_VERSION} exists. The tag
 * has no Dockerfile hash (unlike the derived tag), so a Dockerfile change
 * reaches this image only with the next PI_VERSION change. Throws (causing the
 * caller to fail-fast) when:
 *  - docker is not available or `docker images` fails,
 *  - the docker build fails.
 *
 * Synchronous: the bot must not start the poller until the image is ready.
 */
export function ensurePiRunnerImage(): void {
  const versionedTag = `${IMAGE_NAME}:${PI_VERSION}`;
  const latestTag = `${IMAGE_NAME}:latest`;

  if (imageExists(versionedTag)) {
    // The default runner runs as :latest, which can point to another version
    // (e.g. after PI_VERSION went back), so move it to the pinned one.
    execFileSync('docker', ['tag', versionedTag, latestTag]);
    LogSink.info(`Reusing ${versionedTag}`, TraceTags.DEBUG);
    return;
  }

  LogSink.info(`Building ${versionedTag}...`, TraceTags.DEBUG);
  const args = buildPiRunnerImageArgs(PI_VERSION);
  try {
    execFileSync('docker', args, { stdio: 'inherit' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to build ${versionedTag}.\n` + `Run manually:\n  docker ${args.join(' ')}\n` + `Error: ${msg}`,
    );
  }

  LogSink.info(`Built ${versionedTag} (also tagged ${latestTag})`, TraceTags.DEBUG);
}

/**
 * Lazily ensure a derived `lgr-pi-runner-derived:<hash>-<version>` image
 * exists for the given base image. Returns the resolved tag, which callers
 * should pass to `docker run` instead of the configured base.
 *
 * The default base (`node:lts-slim`) bypasses the derive step and returns the
 * standard `lgr-pi-runner:latest` tag — the default image already covers it.
 */
export function ensurePiRunnerForBase(baseImage: string): string {
  if (baseImage === DEFAULT_BASE_IMAGE) {
    return `${IMAGE_NAME}:latest`;
  }

  const tag = derivedTagForBase(baseImage, PI_VERSION, fs.readFileSync(DOCKERFILE_PATH, 'utf-8'));

  if (imageExists(tag)) {
    return tag;
  }

  LogSink.info(`Building ${tag} from ${baseImage}...`, TraceTags.DEBUG);
  const args = buildPiRunnerImageArgs(PI_VERSION, { baseImage, tag });
  try {
    execFileSync('docker', args, { stdio: 'inherit' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to build derived runner ${tag} from ${baseImage}.\n` +
        `Run manually:\n  docker ${args.join(' ')}\n` +
        `Error: ${msg}`,
    );
  }

  LogSink.info(`Built ${tag}`, TraceTags.DEBUG);
  return tag;
}
