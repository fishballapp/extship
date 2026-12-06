import { describe, expect, it } from '@effect/vitest';
import * as Result from 'effect/Result';
import { strToU8, zipSync } from 'fflate';
import { InvalidPackageError, manifestVersion } from './package.ts';

const zipWithManifest = (content: string) =>
  zipSync({
    'manifest.json': strToU8(content),
    'background.js': strToU8('// background'),
  });

describe('manifestVersion', () => {
  it.each(['1', '1.2', '1.2.3', '1.2.3.4'])(
    'reads valid Chrome version %s from root manifest.json',
    version => {
      const result = manifestVersion(
        zipWithManifest(JSON.stringify({ manifest_version: 3, version })),
      );
      expect(result).toEqual(Result.succeed(version));
    },
  );

  it('rejects bytes that are not a valid zip archive', () => {
    const result = manifestVersion(strToU8('not-a-zip'));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(InvalidPackageError);
      expect(result.failure.message).toMatch(/^Not a zip:/u);
    }
  });

  it('rejects a zip whose manifest.json is nested inside a subdirectory', () => {
    const zip = zipSync({
      'dist/manifest.json': strToU8(JSON.stringify({ manifest_version: 3, version: '1.0.0' })),
    });
    const result = manifestVersion(zip);
    expect(result).toEqual(
      Result.fail(new InvalidPackageError({ message: 'The zip has no manifest.json at its root' })),
    );
  });

  it('rejects a root manifest.json containing malformed JSON', () => {
    const result = manifestVersion(zipWithManifest('{invalid json'));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(InvalidPackageError);
      expect(result.failure.message).toMatch(/^manifest\.json has no valid version:/u);
    }
  });

  it.each([
    { label: 'missing version', payload: { manifest_version: 3 } },
    { label: 'non-string version', payload: { manifest_version: 3, version: 123 } },
    { label: 'empty string', payload: { manifest_version: 3, version: '' } },
    { label: 'prerelease suffix', payload: { manifest_version: 3, version: '1.4.0-beta' } },
    { label: 'more than four parts', payload: { manifest_version: 3, version: '1.2.3.4.5' } },
    { label: 'leading dot', payload: { manifest_version: 3, version: '.1' } },
    { label: 'trailing dot', payload: { manifest_version: 3, version: '1.' } },
    { label: 'v prefix', payload: { manifest_version: 3, version: 'v1.0.0' } },
    { label: 'trailing whitespace', payload: { manifest_version: 3, version: '1.0 ' } },
  ])('rejects manifest.json with $label', ({ payload }) => {
    const result = manifestVersion(zipWithManifest(JSON.stringify(payload)));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(InvalidPackageError);
      expect(result.failure.message).toMatch(/^manifest\.json has no valid version:/u);
    }
  });
});
