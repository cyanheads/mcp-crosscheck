/**
 * @file src/util/certificates.test.ts
 * Which certificate settings a child is handed, and how each path reads from
 * the caller's directory.
 */
import { describe, expect, test } from 'bun:test';
import { delimiter, join } from 'node:path';

import { certificateSettings } from './certificates.js';

const here = process.cwd();
const elsewhere = join(here, 'elsewhere');

describe('certificateSettings', () => {
  test('makes a relative file absolute from the current directory', () => {
    expect(
      certificateSettings({ NODE_EXTRA_CA_CERTS: './ca.pem', SSL_CERT_FILE: 'certs/bundle.pem' }),
    ).toEqual({
      NODE_EXTRA_CA_CERTS: join(here, 'ca.pem'),
      SSL_CERT_FILE: join(here, 'certs', 'bundle.pem'),
    });
  });

  test('makes each relative directory of an SSL_CERT_DIR list absolute, in order', () => {
    const dirs = ['certs', elsewhere, '', '../shared'].join(delimiter);
    expect(certificateSettings({ SSL_CERT_DIR: dirs })).toEqual({
      SSL_CERT_DIR: [join(here, 'certs'), elsewhere, '', join(here, '..', 'shared')].join(
        delimiter,
      ),
    });
  });

  test('leaves absolute paths, empty values, and the setting that is no path as they are', () => {
    const settings = {
      NODE_EXTRA_CA_CERTS: '',
      NODE_USE_SYSTEM_CA: '1',
      SSL_CERT_DIR: '',
      SSL_CERT_FILE: elsewhere,
    };
    expect(certificateSettings(settings)).toEqual(settings);
  });

  test('takes nothing else, and nothing that is unset', () => {
    expect(certificateSettings({ HOME: './home', NODE_OPTIONS: '--inspect' })).toEqual({});
  });
});
