import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const {
  DEFAULT_LOCAL_SIGN_IDENTITY,
  parseCodesigningIdentities,
  resolveMacSignIdentity,
  signMacApp,
} = require('../after-pack-mac.cjs')

const SAMPLE_SECURITY_OUTPUT = [
  '  1) 9CBCFDEB1476A388EF2F261E947791B0EB675946 "Apple Development: user@example.com (TEAM1)" (CSSMERR_TP_CERT_REVOKED)',
  '  2) C7A73734ADC450B5C54ED0F1060E3975FBC3958B "Apple Development: user@example.com (TEAM1)"',
  '  3) 111122223333444455556666777788889999AAAA "Nomi Local Codesign" (CSSMERR_TP_CERT_REVOKED)',
  '  4) AAAA1111BBBB2222CCCC3333DDDD4444EEEE5555 "Nomi Local Codesign"',
  '     4 valid identities found',
].join('\n')

describe('macOS afterPack signing identity resolution', () => {
  it('parses valid codesigning identities and skips revoked or expired certificates', () => {
    expect(parseCodesigningIdentities(SAMPLE_SECURITY_OUTPUT)).toEqual([
      {
        hash: 'C7A73734ADC450B5C54ED0F1060E3975FBC3958B',
        name: 'Apple Development: user@example.com (TEAM1)',
      },
      {
        hash: 'AAAA1111BBBB2222CCCC3333DDDD4444EEEE5555',
        name: DEFAULT_LOCAL_SIGN_IDENTITY,
      },
    ])
  })

  it('prefers explicit NOMI_MAC_SIGN_IDENTITY without probing the keychain', () => {
    const runCommand = vi.fn()
    const resolved = resolveMacSignIdentity({
      env: { NOMI_MAC_SIGN_IDENTITY: '  C7A73734ADC450B5C54ED0F1060E3975FBC3958B  ' },
      runCommand,
    })
    expect(resolved).toEqual({
      identity: 'C7A73734ADC450B5C54ED0F1060E3975FBC3958B',
      source: 'env',
      label: 'C7A73734ADC450B5C54ED0F1060E3975FBC3958B',
    })
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('allows forcing ad-hoc signing via NOMI_MAC_SIGN_IDENTITY=- even when local cert exists', () => {
    const runCommand = vi.fn(() => SAMPLE_SECURITY_OUTPUT)
    const resolved = resolveMacSignIdentity({
      env: { NOMI_MAC_SIGN_IDENTITY: '-' },
      runCommand,
    })
    expect(resolved).toEqual({
      identity: '-',
      source: 'env-ad-hoc',
      label: '-',
    })
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('auto-selects the valid Nomi Local Codesign hash outside CI when env is unset', () => {
    const runCommand = vi.fn(() => SAMPLE_SECURITY_OUTPUT)
    const resolved = resolveMacSignIdentity({ env: {}, runCommand })
    expect(resolved).toEqual({
      identity: 'AAAA1111BBBB2222CCCC3333DDDD4444EEEE5555',
      source: 'local-cert',
      label: 'Nomi Local Codesign (AAAA1111)',
    })
    expect(runCommand).toHaveBeenCalledWith(
      '/usr/bin/security',
      ['find-identity', '-v', '-p', 'codesigning'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
  })

  it('never probes the local keychain in CI and falls back to ad-hoc', () => {
    const runCommand = vi.fn(() => SAMPLE_SECURITY_OUTPUT)
    expect(resolveMacSignIdentity({ env: { CI: 'true' }, runCommand })).toEqual({
      identity: '-',
      source: 'ad-hoc',
      label: '-',
    })
    expect(resolveMacSignIdentity({ env: { CI: '1' }, runCommand })).toEqual({
      identity: '-',
      source: 'ad-hoc',
      label: '-',
    })
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('falls back to ad-hoc when the dedicated local cert is absent or keychain lookup fails', () => {
    const onlyAppleDev = '  1) C7A73734ADC450B5C54ED0F1060E3975FBC3958B "Apple Development: user@example.com (TEAM1)"\n'
    expect(resolveMacSignIdentity({ env: {}, runCommand: () => onlyAppleDev })).toEqual({
      identity: '-',
      source: 'ad-hoc',
      label: '-',
    })
    expect(resolveMacSignIdentity({
      env: {},
      runCommand: () => {
        throw new Error('SecKeychainCopySearchList failed')
      },
    })).toEqual({
      identity: '-',
      source: 'ad-hoc',
      label: '-',
    })
  })

  it('passes the resolved identity to codesign and fails closed when codesign errors', () => {
    const calls = []
    const runCommand = vi.fn((cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return ''
    })
    signMacApp('/tmp/Nomi.app', {
      env: { NOMI_MAC_SIGN_IDENTITY: 'C7A73734ADC450B5C54ED0F1060E3975FBC3958B' },
      runCommand,
    })
    expect(calls).toEqual([
      {
        cmd: '/usr/bin/codesign',
        args: [
          '--force',
          '--deep',
          '--sign',
          'C7A73734ADC450B5C54ED0F1060E3975FBC3958B',
          '--timestamp=none',
          '/tmp/Nomi.app',
        ],
        opts: { stdio: 'inherit' },
      },
    ])

    const failing = vi.fn(() => {
      throw new Error('no identity found')
    })
    expect(() => signMacApp('/tmp/Nomi.app', {
      env: { NOMI_MAC_SIGN_IDENTITY: 'missing-cert' },
      runCommand: failing,
    })).toThrow(/no identity found/)
    expect(failing).toHaveBeenCalledTimes(1)
  })
})
